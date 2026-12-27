// Puts a new MP4 or MOV file together from slices of the old ones. Only the table of contents and the
// pictures around the cuts are new, so the browser copies the rest without this program reading it.
import { box, boxesIn, find, join, longNumberList, numberList, numbers, viewOf } from './boxes.ts'
import { indexAt, NO_SAMPLES, readClock, readMp4, timeOf, type Mp4, type Mp4Track } from './mp4.ts'
import { soundsOf, type Part, type Sound, type Sounds } from './sound.ts'
import type { Subtitle } from './captions.ts'
import type { Slice, Store } from './store.ts'
import { SUBTITLE_SCALE, textSample } from './subtitles.ts'
import type { SoundTrack } from './tracks.ts'

/** A sample of the new file. */
interface Sample extends Slice {
  readonly part: number
  /** Where it is in the source, or what it takes the place of. */
  readonly place: number
  /** When it is shown, in ticks. */
  readonly time: number
  readonly duration: number
  readonly isKey: boolean
  readonly units: number
}

/** A picture of the new video, with its times and its number in the source. */
export interface PictureRef {
  readonly part: number
  readonly index: number
  readonly timestamp: number
  readonly duration: number
  readonly made: Slice | null
  readonly isKey: boolean
}

export interface SplicePart extends Part {
  readonly mp4: Mp4
  readonly video: Mp4Track
}

interface NewTrack {
  readonly from: Mp4Track
  readonly id: number
  /** Ticks per second. */
  readonly scale: number
  /** The stsd box. */
  readonly entry: Uint8Array
  readonly samples: readonly Sample[]
  readonly starts: Float64Array
  readonly durations: Float64Array
  /** Ticks to add to the times, so that no picture is shown before it is decoded. */
  readonly delay: number
  /** Ticks until the first sample. */
  readonly lead: number
}

/** What a new file consists of. */
export interface Assembly {
  /** The file that the new one is modelled on, and its video track. */
  readonly target: Mp4
  readonly video: Mp4Track
  /** Where the pictures go, the sound of each clip, and the texts. */
  readonly parts: readonly SplicePart[]
  readonly clips: readonly SplicePart[]
  readonly texts: readonly SplicePart[]
  /** New subtitles, one after the other, and the contents of the box of their track. */
  readonly subtitles: { readonly texts: readonly Subtitle[]; readonly body: Uint8Array } | null
  readonly pictures: readonly PictureRef[]
  readonly sounds: readonly SoundTrack[]
  /** What to keep outside the pictures, if it is not what the target has. */
  readonly record: Uint8Array | null
  readonly store: Store
}

const LARGE = 2 ** 32
const NO_DURATION = 0xffffffff
const EMPTY_EDIT = 0xffffffff
const NORMAL_SPEED = 0x10000
const CHAPTER_TICKS = 1e7
const NOTHING = new Uint8Array(0)
/** Ticks per second that are fine enough for the times of any video. */
const FINE_SCALE = 90000
/** Ticks per second that are too few for a picture that is shown several times in a row. */
const COARSE_SCALE = 600

export async function splice({ target, video, parts, clips, texts, subtitles, pictures, sounds, record, store }: Assembly): Promise<Blob> {
  const seen = videoTrack(video, pictures, parts, record)
  const findPlace = () => placeFinder(seen, parts)
  const tracks = [
    seen,
    ...(await inTurn(sounds, sound => soundTrack(sound, clips, findPlace(), store))),
    ...(await inTurn(textTracksOf(texts), text => textTrack(text, texts, findPlace(), store))),
    ...(subtitles ? [await subtitleTrack(subtitles.texts, subtitles.body, findPlace(), store)] : []),
  ].filter(track => track.samples.length > 0)
  const used = withIds(inOrderOf(target, tracks), target)
  const { pieces, size, chunks } = arrange(await store.finish(), used)

  const isLarge = size + parts.reduce((sum, { mp4 }) => sum + mp4.movie.length, 0) * 4 >= LARGE / 2
  const head = isLarge ? join(numbers(1), text('mdat'), longNumberList([size + 16])) : join(numbers(size + 8), text('mdat'))
  const movie = box('moov', ...writeMovie(target, used, texts, chunks, isLarge))
  placeMedia(movie, target.brand.length + movie.length + head.length, isLarge)
  const isMov = target.brand.length === 0 || String.fromCharCode(...target.brand.subarray(8, 10)) === 'qt'
  return new Blob([target.brand as BlobPart, movie, head, ...pieces], { type: isMov ? 'video/quicktime' : 'video/mp4' })
}

// The new, private moov now has its final size. Only its chunk offsets depend on that size.
function placeMedia(movie: Uint8Array, begin: number, isLarge: boolean): void {
  const shift = BigInt(begin)
  for (const { type, body } of boxesIn(movie.subarray(8))) {
    if (type !== 'trak') continue
    const places = viewOf(find(body, 'mdia', 'minf', 'stbl', isLarge ? 'co64' : 'stco')!)
    for (let at = 8; at < places.byteLength; at += isLarge ? 8 : 4) {
      if (isLarge) places.setBigUint64(at, places.getBigUint64(at) + shift)
      else places.setUint32(at, places.getUint32(at) + begin)
    }
  }
}

async function inTurn<T, R>(list: readonly T[], use: (one: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  for (const one of list) results.push(await use(one))
  return results
}

/** The tracks of the target in its order, then the ones that only other videos have. */
const inOrderOf = ({ tracks }: Mp4, made: readonly NewTrack[]): NewTrack[] => [
  ...tracks.flatMap(from => made.filter(track => track.from === from)),
  ...made.filter(({ from }) => !tracks.includes(from)),
]

function withIds(tracks: readonly NewTrack[], target: Mp4): NewTrack[] {
  let highest = Math.max(...target.tracks.map(({ id }) => id))
  return tracks.map(track => (target.tracks.includes(track.from) ? track : { ...track, id: ++highest }))
}

const text = (letters: string): Uint8Array<ArrayBuffer> => Uint8Array.from(letters, letter => letter.charCodeAt(0))

/** Ticks per second in which the times of all `tracks` can be given. */
function scaleFor(like: Mp4Track, tracks: readonly (Mp4Track | null)[], isFineEnough = true): number {
  if (isFineEnough && tracks.every(track => track?.scale === like.scale)) return like.scale
  return like.scale * Math.max(1, Math.ceil(FINE_SCALE / like.scale))
}

function videoTrack(from: Mp4Track, pictures: readonly PictureRef[], parts: readonly SplicePart[], record: Uint8Array | null): NewTrack {
  const scale = scaleFor(from, parts.map(({ video }) => video), from.scale >= COARSE_SCALE || pictures.every(({ made }) => !made))
  const samples = pictures.map(({ part, index, timestamp, duration, made, isKey }): Sample => {
    const { video, mp4, from: begin, at } = parts[part]!
    const { offset, size } = video.samples
    const time = Math.round((timestamp - begin + at) * scale)
    const slice = made ?? { file: mp4.file, offset: offset[index]!, size: size[index]! }
    return { part, ...slice, place: offset[index]!, time, duration: Math.round(duration * scale), isKey, units: 1 }
  })
  // The nth picture is decoded when the nth one is shown, only earlier by what the most delayed one needs.
  const order = Float64Array.from(samples, sample => sample.time).sort()
  const delay = samples.reduce((most, { time }, i) => Math.max(most, order[i]! - time), 0)
  const end = samples.reduce((latest, one) => (one.time > latest.time ? one : latest), samples[0]!)
  const durations = order.map((time, i) => (order[i + 1] ?? time + end.duration) - time)
  const entry = entryOf(from)
  const isMixed = record !== null || parts.some(({ video }) => !isEqual(entryOf(video), entry))
  return { from, id: from.id, scale, entry: isMixed ? replaceConfig(entry, record) : entry, samples, starts: order, durations, delay, lead: 0 }
}

const entryOf = ({ body }: Mp4Track): Uint8Array => find(body, 'mdia', 'minf', 'stbl', 'stsd')!

const isEqual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i])

function plainTrack(from: Mp4Track, scale: number, samples: readonly Sample[]): NewTrack {
  const starts = Float64Array.from(samples, sample => sample.time)
  // A gap makes the sample before it longer. Rounding is not a gap.
  for (let i = 1; i < starts.length; i++) {
    const end = starts[i - 1]! + samples[i - 1]!.duration
    if (Math.abs(starts[i]! - end) <= 1) starts[i] = end
  }
  const durations = starts.map((start, i) => (i + 1 < starts.length ? starts[i + 1]! - start : samples[i]!.duration))
  return { from, id: from.id, scale, entry: entryOf(from), samples, starts, durations, delay: 0, lead: starts[0] ?? 0 }
}

type Place = Pick<Sample, 'part' | 'place'>
/** Says where a sample of `source` that is there at `time` belongs. Null stands for something made anew. */
type FindPlace = (time: number, source: SplicePart | null, offset: number) => Place

/** Samples stay where they were in the source if the pictures beside them do, and else go beside those. Has to be asked in rising order. */
function placeFinder({ samples, scale }: NewTrack, parts: readonly SplicePart[]): FindPlace {
  let i = 0
  const shiftOf = ({ from, at }: Part) => at - from
  return (time, source, offset) => {
    while (i + 1 < samples.length && samples[i]!.time < time * scale) i++
    const { part, place } = samples[i]!
    const beside = parts[part]!
    const isBeside = source?.mp4 === beside.mp4 && Math.abs(shiftOf(source) - shiftOf(beside)) < 1 / scale
    return { part, place: isBeside ? offset : place }
  }
}

async function soundTrack(
  { like, likeSource, copied, stretches, mixer }: SoundTrack, clips: readonly SplicePart[], findPlace: FindPlace, store: Store,
): Promise<NewTrack> {
  const trackOf = (clip: SplicePart, id: number) => clip.mp4.tracks.find(track => track.id === id)!
  const model = clips.find(({ mp4 }) => mp4.file === likeSource.file)?.mp4 ?? await readMp4(likeSource.file)
  const from = model!.tracks.find(track => track.id === like.id)!
  const sources = copied.map((track, i) => track && trackOf(clips[i]!, track.id))
  const isRaw = from.samples.units[0]! > 1
  const scale = isRaw ? from.scale : scaleFor(from, sources)
  const samples: Sample[] = []
  type Piece = Sound & { readonly index: number }
  const soundsIn = (clip: number): Sounds<Piece> => {
    const source = sources[clip]!
    const pieceAt = (index: number): Piece | null =>
      index < source.samples.count ? { index, timestamp: timeOf(source, index), duration: source.samples.duration[index]! / source.scale } : null
    return {
      at: async time => pieceAt(Math.max(0, indexAt(source, time))),
      after: async ({ index }) => pieceAt(index + 1),
    }
  }
  for await (const { sound, clip, ...times } of soundsOf(clips, stretches, soundsIn, mixer)) {
    const shared = { time: Math.round(times.time * scale), duration: Math.round(times.duration * scale), isKey: true }
    if (clip === null) {
      samples.push({ ...shared, ...(await store.add(sound.data)), ...findPlace(times.time, null, 0), units: isRaw ? shared.duration : 1 })
      continue
    }
    const { offset, size, units } = sources[clip]!.samples
    const { index } = sound
    const place = findPlace(times.time, clips[clip]!, offset[index]!)
    samples.push({ ...shared, file: clips[clip]!.mp4.file, offset: offset[index]!, size: size[index]!, ...place, units: units[index]! })
  }
  return plainTrack(from, scale, samples)
}

/** The tracks with subtitles or chapters of one kind, at most one for each part. */
type TextTrack = readonly (Mp4Track | null)[]

const textKindOf = (track: Mp4Track): string => boxesIn(entryOf(track).subarray(8))[0]?.type ?? ''

function textTracksOf(parts: readonly SplicePart[]): TextTrack[] {
  const own = parts.map(({ mp4 }) => mp4.tracks.filter(({ kind }) => kind === 'text'))
  const count = Math.max(...own.map(tracks => tracks.length))
  return Array.from({ length: count }, (_, i) => {
    const kind = textKindOf(own.find(tracks => tracks[i])![i]!)
    return own.map(tracks => (tracks[i] && textKindOf(tracks[i]) === kind ? tracks[i] : null))
  })
}

/** What to store so that no text is shown. */
const NO_TEXT: Record<string, Uint8Array> = { tx3g: Uint8Array.of(0, 0), text: Uint8Array.of(0, 0), wvtt: Uint8Array.of(0, 0, 0, 8, 0x76, 0x74, 0x74, 0x65) }

/** Subtitles and chapters. One that a cut goes through is shown for a shorter time. */
async function textTrack(sources: TextTrack, parts: readonly SplicePart[], findPlace: FindPlace, store: Store): Promise<NewTrack> {
  const from = sources.find(track => track !== null)!
  const scale = scaleFor(from, sources)
  const samples: Sample[] = []
  for (const [i, part] of parts.entries()) {
    const { mp4: { file }, from: begin, to, at } = part
    const source = sources[i]
    const add = (slice: Slice, start: number, end: number) => {
      const time = Math.round((start - begin + at) * scale)
      const duration = Math.round((end - begin + at) * scale) - time
      const place = findPlace(start - begin + at, slice.file && part, slice.offset)
      if (duration > 0) samples.push({ ...slice, ...place, time, duration, isKey: true, units: 1 })
    }
    if (!source) {
      // Else the last text of the part before would stay.
      const empty = NO_TEXT[textKindOf(from)]
      if (empty) add(await store.add(empty), begin, to)
      continue
    }
    const { count, offset, size, duration } = source.samples
    for (let n = Math.max(0, indexAt(source, begin)); n < count && timeOf(source, n) < to; n++) {
      const end = Math.min(to, timeOf(source, n) + duration[n]! / source.scale)
      add({ file, offset: offset[n]!, size: size[n]! }, Math.max(begin, timeOf(source, n)), end)
    }
  }
  return plainTrack(from, scale, samples)
}

/** A track that none of the sources has. */
async function subtitleTrack(texts: readonly Subtitle[], body: Uint8Array, findPlace: FindPlace, store: Store): Promise<NewTrack> {
  const samples: Sample[] = []
  let end = 0
  const add = async (text: string, until: number) => {
    const time = Math.round(end * SUBTITLE_SCALE)
    const duration = Math.round(until * SUBTITLE_SCALE) - time
    if (duration > 0) samples.push({ ...(await store.add(textSample(text))), ...findPlace(end, null, 0), time, duration, isKey: true, units: 1 })
    end = until
  }
  for (const { from, to, text } of texts) {
    await add('', from)
    await add(text, to)
  }
  return plainTrack({ id: 0, kind: 'text', body, scale: SUBTITLE_SCALE, skipped: 0, lead: 0, samples: NO_SAMPLES }, SUBTITLE_SCALE, samples)
}

interface Chunks {
  readonly offsets: number[]
  readonly units: number[]
}

// Each track already advances by part. Preserve track order on ties and never move a sample ahead of its predecessor.
function* interleaved(tracks: readonly NewTrack[]) {
  const heads = tracks.map(track => ({ track, index: 0, sample: track.samples[0]!, place: track.samples[0]!.place }))
  while (heads.length) {
    let first = 0
    for (let i = 1; i < heads.length; i++) {
      const a = heads[i]!, b = heads[first]!
      if (a.sample.part < b.sample.part || (a.sample.part === b.sample.part && a.place < b.place)) first = i
    }
    const head = heads[first]!
    const { track, sample } = head
    yield { track, sample }
    const next = track.samples[++head.index]
    if (!next) heads.splice(first, 1)
    else {
      head.place = next.part === sample.part ? Math.max(head.place, next.place) : next.place
      head.sample = next
    }
  }
}

/** Puts the samples of all tracks in the order they have in the source, so that they form long slices. */
function arrange(made: Blob, tracks: readonly NewTrack[]) {
  const pieces: Blob[] = []
  const chunks = new Map<NewTrack, Chunks>(tracks.map(track => [track, { offsets: [], units: [] }]))
  let last: NewTrack | undefined
  let size = 0
  let run = { file: made, from: 0, to: 0 }
  const endRun = () => { if (run.to > run.from) pieces.push(run.file.slice(run.from, run.to)) }
  for (const { track, sample } of interleaved(tracks)) {
    const { offsets, units } = chunks.get(track)!
    if (last === track) units[units.length - 1] = units.at(-1)! + sample.units
    else {
      offsets.push(size)
      units.push(sample.units)
      last = track
    }
    const file = sample.file ?? made
    if (file === run.file && sample.offset === run.to) run = { ...run, to: run.to + sample.size }
    else {
      endRun()
      run = { file, from: sample.offset, to: sample.offset + sample.size }
    }
    size += sample.size
  }
  endRun()
  return { pieces, size, chunks }
}

function* writeMovie(
  source: Mp4, tracks: readonly NewTrack[], parts: readonly SplicePart[], chunks: ReadonlyMap<NewTrack, Chunks>, isLarge: boolean,
): Generator<Uint8Array> {
  const length = Math.max(...tracks.map(track => lengthIn(track, source.scale)))
  const write = (track: NewTrack) => writeTrack(source, tracks, track, chunks.get(track)!, isLarge)
  const others = tracks.filter(({ from }) => !source.tracks.includes(from))
  let next = 0
  for (const { type, bytes, body } of boxesIn(source.movie)) {
    if (type === 'mvhd') yield box(type, withNextId(withLength(body, length), tracks))
    else if (type === 'trak') {
      const from = source.tracks[next++]
      const track = tracks.find(one => one.from === from)
      if (track) yield write(track)
    } else if (type === 'udta') yield box(type, writeUserData(body, parts))
    else yield bytes
  }
  for (const track of others) yield write(track)
}

const lengthIn = ({ lead, durations, scale }: NewTrack, movieScale: number): number =>
  Math.ceil(((lead + durations.reduce((sum, duration) => sum + duration, 0)) / scale) * movieScale)

function writeTrack(
  source: Mp4, tracks: readonly NewTrack[], track: NewTrack, chunks: Chunks, isLarge: boolean,
): Uint8Array {
  const { from, id, scale, lead, delay, durations } = track
  const empty = Math.round((lead / scale) * source.scale)
  const length = lengthIn(track, source.scale)
  const edits = [...(empty > 0 ? [[empty, EMPTY_EDIT, NORMAL_SPEED]] : []), [length - empty, delay, NORMAL_SPEED]]
  const total = durations.reduce((sum, duration) => sum + duration, 0)
  const write = (body: Uint8Array): Uint8Array[] => boxesIn(body).flatMap(({ type, bytes, body: inner }) => {
    if (type === 'tkhd') return [box(type, withTrackLength(withTrackId(inner, id), length)), box('edts', box('elst', numbers(0, edits.length, ...edits.flat())))]
    if (type === 'mdhd') return [box(type, withLength(withScale(inner, scale), total))]
    if (type === 'edts') return []
    if (type === 'tref') return source.tracks.includes(from) ? writeReferences(inner, tracks) : []
    if (type === 'mdia' || type === 'minf') return [box(type, ...write(inner))]
    if (type === 'stbl') return [box(type, ...writeTable(track, chunks, isLarge))]
    return [bytes]
  })
  return box('trak', ...write(from.body))
}

/** Tracks can name others, such as one with chapters. Those that are gone must not be named. */
function writeReferences(body: Uint8Array, tracks: readonly NewTrack[]): Uint8Array[] {
  const kept = boxesIn(body).flatMap(({ type, body: list }) => {
    const ids = Array.from({ length: list.length >> 2 }, (_, i) => viewOf(list).getUint32(i * 4))
      .filter(id => tracks.some(track => track.id === id))
    return ids.length ? [box(type, numbers(...ids))] : []
  })
  return kept.length ? [box('tref', ...kept)] : []
}

function* writeTable(track: NewTrack, chunks: Chunks, isLarge: boolean): Generator<Uint8Array> {
  const { entry, samples, starts, durations, delay } = track
  yield box('stsd', entry)
  yield box('stts', table(runs(samples, (sample, i) => durations[i]! / sample.units)))
  const shift = ({ time }: Sample, i: number) => time + delay - starts[i]!
  if (track.from.kind === 'video' && samples.some(shift)) yield box('ctts', table(runs(samples, shift)))
  if (samples.some(sample => !sample.isKey)) {
    const keys = samples.flatMap((sample, i) => (sample.isKey ? [i + 1] : []))
    yield box('stss', numbers(0, keys.length), numberList(keys))
  }
  const layout: number[] = []
  chunks.units.forEach((units, i) => { if (units !== chunks.units[i - 1]) layout.push(i + 1, units, 1) })
  yield box('stsc', numbers(0, layout.length / 3), numberList(layout))
  yield box('stsz', writeSizes(samples))
  const places = chunks.offsets
  yield box(isLarge ? 'co64' : 'stco', numbers(0, places.length), isLarge ? longNumberList(places) : numberList(places))
}

function writeSizes(samples: readonly Sample[]): Uint8Array {
  const [first] = samples
  const each = first!.size / first!.units
  if (samples.every(({ size, units }) => size === each * units)) return numbers(0, each, samples.reduce((sum, { units }) => sum + units, 0))
  return join(numbers(0, 0, samples.length), numberList(samples.map(({ size }) => size)))
}

/** How often each value comes in a row. */
function runs(samples: readonly Sample[], valueOf: (sample: Sample, index: number) => number): [count: number, value: number][] {
  const found: [number, number][] = []
  samples.forEach((sample, i) => {
    const value = valueOf(sample, i)
    const last = found.at(-1)
    if (last?.[1] === value) last[0] += sample.units
    else found.push([sample.units, value])
  })
  return found
}

const table = (rows: readonly (readonly number[])[]): Uint8Array => join(numbers(0, rows.length), numberList(rows.flat()))

/** An mvhd or mdhd box with another length. */
function withLength(body: Uint8Array, length: number): Uint8Array {
  const { lengthAt, isLong } = readClock(body)
  return join(body.subarray(0, lengthAt), isLong ? longNumberList([length]) : numbers(Math.min(length, NO_DURATION)), body.subarray(lengthAt + (isLong ? 8 : 4)))
}

function withTrackLength(body: Uint8Array, length: number): Uint8Array {
  const isLong = body[0] === 1
  const at = isLong ? 28 : 20
  return join(body.subarray(0, at), isLong ? longNumberList([length]) : numbers(Math.min(length, NO_DURATION)), body.subarray(at + (isLong ? 8 : 4)))
}

/** `body` with another number at `at`. */
const withNumber = (body: Uint8Array, at: number, value: number): Uint8Array =>
  join(body.subarray(0, at), numbers(value), body.subarray(at + 4))

const withTrackId = (body: Uint8Array, id: number): Uint8Array => withNumber(body, body[0] === 1 ? 20 : 12, id)
const withScale = (body: Uint8Array, scale: number): Uint8Array => withNumber(body, body[0] === 1 ? 20 : 12, scale)

/** An mvhd box ends with a number that no track has yet. */
const withNextId = (body: Uint8Array, tracks: readonly NewTrack[]): Uint8Array =>
  withNumber(body, body.length - 4, Math.max(viewOf(body).getUint32(body.length - 4), ...tracks.map(({ id }) => id + 1)))

const PICTURE_ENTRY_HEAD = 78

/**
 * Puts another decoder record into an stsd box, if there is one. What is said about Dolby Vision goes, as the new
 * pictures do not have its data. The video is then shown as the HDR video that it is as well.
 */
function replaceConfig(entry: Uint8Array, record: Uint8Array | null): Uint8Array {
  const { type, body } = boxesIn(entry.subarray(8))[0]!
  const boxes = boxesIn(body.subarray(PICTURE_ENTRY_HEAD)).flatMap(one => {
    if (one.type === 'avcC' || one.type === 'hvcC') return [record ? box(one.type, record) : one.bytes]
    return ['dvcC', 'dvvC', 'dvwC'].includes(one.type) ? [] : [one.bytes]
  })
  return join(entry.subarray(0, 8), box(type, body.subarray(0, PICTURE_ENTRY_HEAD), ...boxes))
}

/** Everything that people or cameras noted about the video, with the chapters moved. */
function writeUserData(body: Uint8Array, parts: readonly SplicePart[]): Uint8Array {
  const boxes = boxesIn(body)
  const size = boxes.reduce((sum, { bytes }) => sum + bytes.length, 0)
  return join(...boxes.map(({ type, bytes, body: inner }) => (type === 'chpl' ? box(type, moveChapters(inner, parts)) : bytes)), body.subarray(size))
}

interface Chapter { start: number; title: Uint8Array }

function chaptersIn(body: Uint8Array): Chapter[] {
  const listAt = body[0] ? 9 : 5
  const chapters: Chapter[] = []
  for (let at = listAt, left = body[listAt - 1] ?? 0; left > 0 && at + 9 <= body.length; left--) {
    const end = at + 9 + body[at + 8]!
    chapters.push({ start: Number(viewOf(body).getBigUint64(at)) / CHAPTER_TICKS, title: body.subarray(at + 8, end) })
    at = end
  }
  return chapters
}

/** The list of chapters that many programs write besides or instead of a track. */
function moveChapters(body: Uint8Array, parts: readonly SplicePart[]): Uint8Array {
  const listAt = body[0] ? 9 : 5
  const moved = parts.flatMap(({ mp4, from, to, at }) => {
    const chapters = chaptersIn(find(mp4.movie, 'udta', 'chpl') ?? NOTHING)
    return chapters.flatMap(({ start, title }, i) => {
      const end = chapters[i + 1]?.start ?? Infinity
      return start < to && end > from ? [join(longNumberList([Math.round((Math.max(start, from) - from + at) * CHAPTER_TICKS)]), title)] : []
    })
  })
  const kept = moved.slice(0, 255)
  return join(body.subarray(0, listAt - 1), Uint8Array.of(kept.length), kept.length ? join(...kept) : NOTHING)
}

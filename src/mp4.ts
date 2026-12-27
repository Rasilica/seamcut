import { boxesIn, find, readHead, viewOf, type Box } from './boxes.ts'
import { CannotCut } from './errors.ts'

/** What a track holds, one entry for each sample. A sample is a picture, a piece of sound or a text. */
export interface Samples {
  readonly count: number
  /** Where it is in the file. */
  readonly offset: Float64Array
  readonly size: Uint32Array
  /** When it is decoded, in ticks. */
  readonly start: Float64Array
  readonly duration: Uint32Array
  /** How much later than decoded it is shown. */
  readonly shift: Int32Array
  readonly isKey: Uint8Array
  /** Raw sound has a sample for every value of the wave. Here many of them count as one. */
  readonly units: Uint32Array
}

export interface Mp4Track {
  readonly id: number
  readonly kind: 'video' | 'sound' | 'text' | 'other'
  /** Its box in the table of contents. */
  readonly body: Uint8Array
  /** Ticks per second. */
  readonly scale: number
  /** Ticks from the beginning of the stored track to what is shown first. */
  readonly skipped: number
  /** Seconds that pass before the track begins. */
  readonly lead: number
  readonly samples: Samples
}

export interface Mp4 {
  readonly file: Blob
  /** The first box, which names the kinds of player that the file is for. */
  readonly brand: Uint8Array
  /** The contents of the table of contents. */
  readonly movie: Uint8Array
  readonly scale: number
  readonly tracks: readonly Mp4Track[]
}

const LONGEST_HEAD = 16
const RAW_SAMPLES_AS_ONE = 1024
/** Forms of raw sound that store 8 bits but say that they are 16. */
const LAWS = ['ulaw', 'alaw']
const RAW_SOUND = ['raw ', 'twos', 'sowt', 'lpcm', 'in24', 'in32', 'fl32', 'fl64', 'NONE', 'ipcm', 'fpcm', ...LAWS]
const KINDS: Record<string, Mp4Track['kind']> = { vide: 'video', soun: 'sound', text: 'text', sbtl: 'text', subt: 'text', clcp: 'text' }

/** Null when the file is of another kind or in fragments, which have no common table of contents. */
export async function readMp4(file: Blob): Promise<Mp4 | null> {
  let brand = new Uint8Array(0)
  for (let at = 0; at < file.size;) {
    const head = readHead(new Uint8Array(await file.slice(at, at + LONGEST_HEAD).arrayBuffer()))
    if (!head || !/^[\w ]{4}$/.test(head.type) || head.size < head.head) return null
    const load = async () => new Uint8Array(await file.slice(at, Math.min(file.size, at + head.size)).arrayBuffer())
    if (head.type === 'ftyp') brand = await load()
    if (head.type === 'moov') return readMovie(file, brand, (await load()).subarray(head.head))
    at += head.size
  }
  return null
}

function readMovie(file: Blob, brand: Uint8Array, movie: Uint8Array): Mp4 | null {
  const header = find(movie, 'mvhd')
  if (!header || find(movie, 'mvex')) return null
  const scale = readClock(header).scale
  const tracks: Mp4Track[] = []
  for (const { type, body } of boxesIn(movie)) {
    if (type !== 'trak') continue
    const track = readTrack(body, scale)
    if (!track) return null
    tracks.push(track)
  }
  return { file, brand, movie, scale, tracks }
}

/** The ticks per second and the place of the length in an mvhd or mdhd box. */
export function readClock(body: Uint8Array): { scale: number; lengthAt: number; isLong: boolean } {
  const isLong = body[0] === 1
  return { scale: viewOf(body).getUint32(isLong ? 20 : 12), lengthAt: isLong ? 24 : 16, isLong }
}

function readTrack(body: Uint8Array, movieScale: number): Mp4Track | null {
  const header = find(body, 'tkhd')
  const clock = find(body, 'mdia', 'mdhd')
  const handler = find(body, 'mdia', 'hdlr')
  const table = find(body, 'mdia', 'minf', 'stbl')
  if (!header || !clock || !handler || !table) return null
  const id = viewOf(header).getUint32(header[0] === 1 ? 20 : 12)
  const kind = KINDS[String.fromCharCode(...handler.subarray(8, 12))] ?? 'other'
  const { scale } = readClock(clock)
  if (kind === 'other') return { id, kind, body, scale, skipped: 0, lead: 0, samples: NO_SAMPLES }
  const samples = readSamples(table)
  return samples && { id, kind, body, scale, ...readEdits(find(body, 'edts', 'elst'), movieScale), samples }
}

/** Only a delay and one stretch of the track are common. */
function readEdits(list: Uint8Array | null, movieScale: number): { skipped: number; lead: number } {
  if (!list) return { skipped: 0, lead: 0 }
  const view = viewOf(list)
  const isLong = list[0] === 1
  let lead = 0
  let skipped: number | null = null
  for (let i = 0, at = 8; i < view.getUint32(4); i++, at += isLong ? 20 : 12) {
    const length = isLong ? Number(view.getBigUint64(at)) : view.getUint32(at)
    const from = isLong ? Number(view.getBigInt64(at + 8)) : view.getInt32(at + 4)
    if (from >= 0 && skipped !== null) throw new CannotCut('edits', 'The video is put together from several stretches by an edit list, which is not supported.')
    if (from >= 0) skipped = from
    else if (skipped === null) lead += length / movieScale
  }
  return { skipped: skipped ?? 0, lead }
}

export const NO_SAMPLES = emptySamples(0)

function emptySamples(count: number): Samples {
  return {
    count, offset: new Float64Array(count), size: new Uint32Array(count), start: new Float64Array(count),
    duration: new Uint32Array(count), shift: new Int32Array(count), isKey: new Uint8Array(count), units: new Uint32Array(count).fill(1),
  }
}

/** Calls `use` for each entry of a table of pairs or triples that begins behind its count. */
function forEntries(body: Uint8Array, width: number, use: (at: number, view: DataView, index: number) => void): void {
  const view = viewOf(body)
  const count = view.getUint32(4)
  for (let i = 0; i < count; i++) use(8 + i * width, view, i)
}

/** Where each chunk of samples is and how many it has. */
function readChunks(table: Uint8Array): { offsets: number[]; counts: number[] } | null {
  const short = find(table, 'stco')
  const long = find(table, 'co64')
  const layout = find(table, 'stsc')
  if (!layout || !(short ?? long)) return null
  const offsets: number[] = []
  if (short) forEntries(short, 4, (at, view) => offsets.push(view.getUint32(at)))
  else forEntries(long!, 8, (at, view) => offsets.push(Number(view.getBigUint64(at))))
  const counts = new Array<number>(offsets.length).fill(0)
  let isPlain = true
  forEntries(layout, 12, (at, view, i) => {
    const isLast = i + 1 === view.getUint32(4)
    counts.fill(view.getUint32(at + 4), view.getUint32(at) - 1, isLast ? undefined : view.getUint32(at + 12) - 1)
    isPlain &&= view.getUint32(at + 8) === 1
  })
  return isPlain ? { offsets, counts } : null
}

function readSamples(table: Uint8Array): Samples | null {
  const entry = boxesIn(find(table, 'stsd')?.subarray(8) ?? new Uint8Array(0))
  const sizes = find(table, 'stsz')
  const times = find(table, 'stts')
  const chunks = readChunks(table)
  if (entry.length !== 1 || !sizes || !times || !chunks) return null
  if (RAW_SOUND.includes(entry[0]!.type)) return readRawSound(entry[0]!, times, chunks)

  const sizeView = viewOf(sizes)
  const same = sizeView.getUint32(4)
  const count = sizeView.getUint32(8)
  const samples = emptySamples(count)
  let i = 0
  chunks.offsets.forEach((offset, chunk) => {
    for (let end = Math.min(count, i + chunks.counts[chunk]!); i < end; i++) {
      samples.offset[i] = offset
      samples.size[i] = same || sizeView.getUint32(12 + i * 4)
      offset += samples.size[i]!
    }
  })
  let sample = 0
  let time = 0
  forEntries(times, 8, (at, view) => {
    const duration = view.getUint32(at + 4)
    for (const end = Math.min(count, sample + view.getUint32(at)); sample < end; sample++, time += duration) {
      samples.start[sample] = time
      samples.duration[sample] = duration
    }
  })
  if (i < count || sample < count) throw new CannotCut('damaged', 'The table of contents of the video is damaged.')
  sample = 0
  forEntries(find(table, 'ctts') ?? new Uint8Array(8), 8, (at, view) => {
    const end = Math.min(count, sample + view.getUint32(at))
    samples.shift.fill(view.getInt32(at + 4), sample, end)
    sample = end
  })
  const keys = find(table, 'stss')
  if (keys) forEntries(keys, 4, (at, view) => { samples.isKey[view.getUint32(at) - 1] = 1 })
  else samples.isKey.fill(1)
  return samples
}

/** Raw sound, for which the table of sizes cannot be relied on. */
function readRawSound(entry: Box, times: Uint8Array, { offsets, counts }: { offsets: number[]; counts: number[] }): Samples | null {
  const view = viewOf(entry.body)
  const version = view.getUint16(8)
  const bits = LAWS.includes(entry.type) ? 8 : view.getUint16(18)
  const size = version === 2 ? view.getUint32(56) : version === 1 ? view.getUint32(36) : (view.getUint16(16) * bits) / 8
  if (viewOf(times).getUint32(4) !== 1 || viewOf(times).getUint32(12) !== 1 || !(size >= 1)) return null
  const samples = emptySamples(counts.reduce((sum, count) => sum + Math.ceil(count / RAW_SAMPLES_AS_ONE), 0))
  let i = 0
  let time = 0
  offsets.forEach((offset, chunk) => {
    for (let rest = counts[chunk]!; rest > 0; i++) {
      const units = Math.min(rest, RAW_SAMPLES_AS_ONE)
      samples.offset[i] = offset
      samples.size[i] = units * size
      samples.start[i] = time
      samples.duration[i] = samples.units[i] = units
      offset += units * size
      time += units
      rest -= units
    }
  })
  samples.isKey.fill(1)
  return samples
}

/** When a sample is shown or heard, in seconds. */
export const timeOf = ({ samples, skipped, scale, lead }: Mp4Track, i: number): number =>
  (samples.start[i]! + samples.shift[i]! - skipped) / scale + lead

/** The last sample that starts at or before `time`, for tracks that are stored in the order they are heard. */
export function indexAt(track: Mp4Track, time: number): number {
  let low = 0
  let high = track.samples.count
  while (low < high) {
    const middle = (low + high) >> 1
    if (timeOf(track, middle) <= time + 1e-9) low = middle + 1
    else high = middle
  }
  return low - 1
}


import type { EncodedPacket } from 'mediabunny'
import { active, type AudioFx } from './audiofx.ts'
import { BackgroundFiles, type Background } from './background.ts'
import { blenderOf } from './blend.ts'
import type { Origin } from './codec.ts'
import { converterOf, drawCard, Easel, shownSize, type Drawable, type Painter } from './color.ts'
import type { Effects } from './effects.ts'
import { Reencoder, type Order } from './encode.ts'
import { CannotCut } from './errors.ts'
import { layOut, textsOf, type LaidClip, type OpenedClip, type Stage } from './layout.ts'
import { readMp4, timeOf, type Mp4 } from './mp4.ts'
import { eachPicture, type Planned, type Skim } from './pictures.ts'
import { TOLERANCE, type Step } from './plan.ts'
import { isMatroska, rewrite } from './rewrite.ts'
import type { Part } from './sound.ts'
import { fitOf, frameOf, open, type Cuttable } from './source.ts'
import { splice, type PictureRef } from './splice.ts'
import { Store } from './store.ts'
import { linedUp, subtitleTrackBody } from './subtitles.ts'
import { soundTracksOf } from './tracks.ts'

export interface CutOptions {
  /** Process the first original sound track on export. */
  audio?: AudioFx
  /** Extra sound mixed into the first audio track. */
  background?: readonly Background[]
  /**
   * An empty file in the browser's own storage, for everything that has to be written anew. Without it
   * that stays in memory. MKV files, and MP4 files in fragments, are written anew as a whole.
   */
  scratch?: FileSystemFileHandle | undefined
  /**
   * With 'copy' no pictures are encoded. Audio edits still encode sound. Each part then loses the pictures that would need it, mostly those
   * from its beginning to the next complete picture. For videos where `canEncode` says no. Pictures then
   * cannot blend, fade or get captions.
   */
  only?: 'copy' | undefined
  /** Called with a number from 0 to 1. */
  onProgress?: (done: number) => void
  signal?: AbortSignal
}

/** What a video shows from `from` until `to`, in seconds, and what is done to it. */
export interface Clip extends Effects {
  readonly file: Blob
  readonly from: number
  readonly to: number
}

export interface CutResult {
  /**
   * The new video. Of MP4 and MOV files it consists of slices of the sources and takes no memory, but
   * the sources have to stay where they are until the new video is saved.
   */
  file: Blob
  /**
   * The parts as they were cut. The times can differ from the given ones by less than a picture, or by more
   * with `only: 'copy'`. Parts that blend overlap.
   */
  parts: Part[]
  /** Pictures that are exactly the ones of the source. */
  copied: number
  /** Pictures that were encoded again or drawn. */
  encoded: number
}

/**
 * Browsers encode quickly rather than well, so they need far more bits than the source for the same
 * quality. A source that already has plenty needs less on top.
 */
const BITRATE_FACTOR = 6
const LEAST_BITRATE_FACTOR = 2
const PLENTY_OF_BITS_PER_PIXEL = 0.5
const LEAST_BITS_PER_PIXEL = 0.12
const PICTURES_TO_MEASURE = 200
/** For whole videos, where a new file many times as large as the old ones would be a surprise. */
const CONVERSION_BITRATE_FACTOR = 1.5
const DRAWN_DEPTH = 8

/**
 * Keeps the given parts of a video, in the given order, and leaves out the rest.
 *
 * @param file - an MP4, MOV or MKV file with H.264 or HEVC video
 * @param ranges - when each part begins and ends, in seconds
 */
export const cut = (file: Blob, ranges: readonly (readonly [start: number, end: number])[], options: CutOptions = {}): Promise<CutResult> =>
  join(ranges.map(([from, to]) => ({ file, from, to })), options)

/**
 * Puts parts of one or more videos together, in the given order. The new video is like the one that most
 * of it comes from. Videos with the same kind of pictures are copied, and only others are converted.
 * Where something is done to a clip, only those pictures and that sound are made anew.
 */
export async function join(clips: readonly Clip[], options: CutOptions = {}): Promise<CutResult> {
  const sources = new Map<Blob, Cuttable>()
  const audio = new BackgroundFiles()
  try {
    for (const { file } of clips) if (!sources.has(file)) sources.set(file, await open(file))
    return await joinOpened(clips.map(({ file, ...clip }) => ({ ...clip, source: sources.get(file)! })), options, audio)
  } finally {
    audio.close()
    for (const { input } of sources.values()) input.dispose()
  }
}

async function joinOpened(clips: readonly OpenedClip[], options: CutOptions, audio: BackgroundFiles): Promise<CutResult> {
  const target = await targetOf(clips)
  if (!target) throw new CannotCut('nothing', 'There is nothing to keep.')
  const isCopied = options.only === 'copy'
  if (isCopied && clips.some(isDrawn)) throw new CannotCut('encoder', 'Pictures cannot blend, fade or get captions without being encoded.')
  const { clips: laid, stages } = await layOut(clips, target, isCopied)
  if (stages.length === 0) throw new CannotCut('nothing', 'There is nothing to keep.')
  const { parts, record } = await equip(stages, target)
  const files = new Map<Cuttable, Mp4 | null>()
  for (const { source } of parts) if (!files.has(source)) files.set(source, await readMp4(source.file))
  const canSplice = [...files.values()].every(mp4 => mp4 !== null)

  const counts = { copied: 0, encoded: 0 }
  // Copying costs nothing where the new file is made of slices.
  const isWork = (step: Step<EncodedPacket>, { isPlain }: Planned) => step.kind === 'encode' || !canSplice || !isPlain
  const all = parts.reduce((sum, part) => part.steps.filter(step => isWork(step, part)).reduce((more, step) => more + countOf(step), sum), 0)
  let done = 0
  const onPicture = (isMade: boolean, isWork: boolean) => {
    options.signal?.throwIfAborted()
    counts[isMade ? 'encoded' : 'copied']++
    if (isWork) options.onProgress?.(Math.min(1, ++done / Math.max(1, all)))
  }
  const last = laid.at(-1)!
  const layers = await audio.layers(options.background ?? [], last.at + last.to - last.from)
  const sounds = await soundTracksOf(laid, layers, audio, active(options.audio) ? options.audio : undefined)
  const file = canSplice
    ? await assemble(parts, laid, target, files as Map<Cuttable, Mp4>, record, sounds, onPicture, options.scratch)
    : await withTexts(await rewrite({ target, parts, clips: laid, record, sounds, onPicture }, options.scratch), laid, target)
  options.onProgress?.(1)
  return { file, parts: laid.map(({ from, to, at }) => ({ from, to, at })), ...counts }
}

/** Puts new subtitles into an MP4 file that was in fragments, and is not any more. */
async function withTexts(file: Blob, laid: readonly LaidClip[], { input }: Cuttable): Promise<Blob> {
  const subtitles = linedUp(laid)
  if (!subtitles.length || (await isMatroska(input))) return file
  return (await join([{ file, from: 0, to: Infinity, subtitles }])).file
}

/** Whether something is done to the pictures of a clip. */
const isDrawn = ({ blend, fadeIn, fadeOut, captions }: Effects): boolean => !!(blend || fadeIn || fadeOut || captions?.length)

const countOf = (step: Step<EncodedPacket>): number =>
  step.kind === 'encode' ? step.shown.length : step.last.sequenceNumber - step.first.sequenceNumber + 1

/**
 * The video that the new one is modelled on: the one that leaves the least to be converted, but only if
 * this browser can read what has to be, and encode pictures like its own. What is drawn has 8 bits for
 * each color, so nothing is converted to HDR, and nothing blends, fades or gets captions there.
 */
export async function targetOf(clips: readonly OpenedClip[]): Promise<Cuttable | null> {
  const sources = [...new Set(clips.map(({ source }) => source))]
  const seconds = (source: Cuttable) => clips.reduce((sum, clip) => sum + (clip.source === source ? clip.to - clip.from : 0), 0)
  const choices = await Promise.all(sources.map(async target => {
    const fits = await Promise.all(sources.map(source => fitOf(source, target)))
    const converted = sources.filter((_, i) => fits[i] === 'converted')
    return { target, converted, lost: converted.reduce((sum, source) => sum + seconds(source), 0) }
  }))
  for (const { target, converted } of choices.toSorted((a, b) => a.lost - b.lost || seconds(b.target) - seconds(a.target))) {
    const drawn = clips.some(isDrawn) ? sources : converted
    const canRead = await Promise.all(drawn.map(({ video }) => video.canDecode()))
    if (!drawn.length || (canRead.every(Boolean) && (await canDraw(target)))) return target
  }
  if (sources.length === 0) return null
  throw new CannotCut('encoder', sources.length > 1
    ? 'This browser cannot bring these videos into the same form.'
    : 'This browser cannot draw pictures like the ones of this video, so they cannot blend, fade or get captions.')
}

/** Whether pictures can be drawn into a video like this one. If not, its pictures cannot blend, fade or get captions. */
export const canDraw = async (target: Cuttable): Promise<boolean> =>
  target.codec.read(target.config.description!).depth === DRAWN_DEPTH && canEncode(target)

/** Gives every stage its encoder and its parameter sets, and collects all of these in one record. */
async function equip(stages: readonly Stage[], target: Cuttable): Promise<{ parts: Planned[]; record: Uint8Array | null }> {
  const { codec, config } = target
  const origins = new Map<Cuttable, Origin>()
  let record: Uint8Array | null = null
  const all = () => record ?? config.description!
  const targetOrigin = codec.origin(config.description!)
  for (const { source, fit } of stages) {
    if (origins.has(source)) continue
    if (fit !== 'renumbered') {
      origins.set(source, targetOrigin)
      continue
    }
    const sets = codec.combine(all(), source.config.description!, 'video')
    record = sets.record
    origins.set(source, sets)
  }
  const frame = await frameOf(target)
  const studioFor = async (some: readonly Stage[], isConversion: boolean): Promise<Studio | null> => {
    if (!some.some(({ steps }) => steps.some(({ kind }) => kind === 'encode'))) return null
    const reencoder = await Reencoder.create({ ...(await measure(target, some, isConversion)), record: all() })
    record = reencoder.sets.record
    const isDrawing = isConversion || some.some(({ drawn }) => drawn)
    return { reencoder, easel: isDrawing ? new Easel(frame, await reencoder.takesDrawn(drawCard(frame))) : null }
  }
  const atSeams = await studioFor(stages.filter(({ isLong }) => !isLong), false)
  const forWhole = await studioFor(stages.filter(({ isLong }) => isLong), true)
  const parts = await Promise.all(stages.map(async (stage): Promise<Planned> => {
    const { source, track, steps, from, to, at, fit } = stage
    const studio = stage.isLong ? forWhole : atSeams
    return {
      source, track, steps, from, to, at,
      origin: origins.get(source)!,
      isPlain: fit !== 'renumbered',
      reencoder: studio?.reencoder ?? null,
      painter: studio ? await painterFor(stage, studio) : undefined,
    }
  }))
  return { parts, record }
}

/** An encoder and what draws for it. */
interface Studio { readonly reencoder: Reencoder; readonly easel: Easel | null }

async function painterFor({ source, fit, steps, drawn }: Stage, { easel }: Studio): Promise<Painter | undefined> {
  const seen = async (clip: LaidClip) => ({ clip, frame: await drawableOf(clip.source) })
  if (!easel || (!drawn && fit !== 'converted')) return undefined
  if (!drawn) return converterOf(await drawableOf(source), easel)
  const shown = steps.flatMap(step => (step.kind === 'encode' ? step.shown : []))
  return blenderOf(shown, await seen(drawn.clip), drawn.under && (await seen(drawn.under)), easel)
}

async function drawableOf(source: Cuttable): Promise<Drawable> {
  const frame = await frameOf(source)
  return frame.isFullRange ? { ...frame, isSqueezed: !!(await encoderLike(source))?.isSqueezed } : frame
}

type OnPicture = (isMade: boolean, isWork: boolean) => void

/** Makes the new file of slices of the old ones. Only the pictures at the cuts are read or made. */
async function assemble(
  planned: readonly Planned[], laid: readonly LaidClip[], target: Cuttable, files: ReadonlyMap<Cuttable, Mp4>, record: Uint8Array | null,
  sounds: Awaited<ReturnType<typeof soundTracksOf>>, onPicture: OnPicture, scratch?: FileSystemFileHandle,
): Promise<Blob> {
  const videoOf = (source: Cuttable) => files.get(source)!.tracks.find(({ id }) => id === source.video.id)!
  const inFile = ({ source, from, to, at }: Part & { source: Cuttable }) => ({ from, to, at, mp4: files.get(source)!, video: videoOf(source) })
  const parts = planned.map(inFile)
  const skim: Skim = function* (part, first, last) {
    const { video } = parts[part]!
    for (let index = first.sequenceNumber; index <= last.sequenceNumber; index++) {
      const timestamp = timeOf(video, index)
      // What is stored behind the first picture but shown before it cannot be decoded without earlier ones.
      if (timestamp < first.timestamp - TOLERANCE) continue
      yield { index, timestamp, duration: video.samples.duration[index]! / video.scale, isKey: video.samples.isKey[index] === 1 }
    }
  }
  const store = new Store(scratch)
  try {
    const pictures: PictureRef[] = []
    await eachPicture(planned, skim, async ({ data, isMade, ...picture }) => {
      const { part } = picture
      pictures.push({ ...picture, made: data && (await store.add(data)) })
      onPicture(isMade, isMade || !planned[part]!.isPlain)
    })
    const texts = linedUp(laid)
    const subtitles = texts.length ? { texts, body: subtitleTrackBody(...shownSize(await frameOf(target))) } : null
    return await splice({
      target: files.get(target)!, video: videoOf(target), parts, clips: laid.map(inFile), texts: textsOf(laid).map(inFile), subtitles, pictures, sounds, record, store,
    })
  } catch (error) {
    await store.abandon()
    throw error
  }
}

const tried = new WeakMap<Cuttable, Promise<Reencoder | null>>()

/** What encodes pictures like those of the video in this browser, or null. */
function encoderLike(source: Cuttable): Promise<Reencoder | null> {
  const answer = tried.get(source) ?? tryToEncode(source)
  tried.set(source, answer)
  return answer
}

/** Whether this browser can encode pictures like those of the video. If not, only `only: 'copy'` works. */
export const canEncode = async (source: Cuttable): Promise<boolean> => !!(await encoderLike(source))

async function tryToEncode(source: Cuttable): Promise<Reencoder | null> {
  try {
    return await Reencoder.create({ ...(await measure(source, [], false)), record: source.config.description! })
  } catch (error) {
    if (error instanceof CannotCut) return null
    throw error
  }
}

/** The bit rate has to suit the most demanding of the pictures to encode, which can be far above the average. */
async function measure({ video, config, codec }: Cuttable, clips: readonly Stage[], isConversion: boolean): Promise<Omit<Order, 'record'>> {
  const { averageBitrate, averagePacketRate } = await video.computePacketStats(PICTURES_TO_MEASURE)
  const shared = { codec, config, shape: codec.read(config.description!) }
  const size = config.codedWidth! * config.codedHeight!
  if (isConversion) {
    const rates = await Promise.all(clips.map(async ({ source }) => (await source.video.computePacketStats(PICTURES_TO_MEASURE)).averagePacketRate))
    const rate = Math.max(...rates)
    const bitrate = Math.max(averageBitrate * CONVERSION_BITRATE_FACTOR, size * rate * LEAST_BITS_PER_PIXEL)
    return { ...shared, rate, bitrate }
  }
  const bitrates = [averageBitrate]
  for (const { track, steps } of clips) for (const step of steps) {
    if (step.kind === 'encode') bitrates.push(await track.bitrate(step.first, step.last))
  }
  const highest = Math.max(...bitrates)
  const pixels = size * averagePacketRate
  const good = Math.min(highest * BITRATE_FACTOR, pixels * PLENTY_OF_BITS_PER_PIXEL)
  const bitrate = Math.max(good, highest * LEAST_BITRATE_FACTOR, pixels * LEAST_BITS_PER_PIXEL)
  return { ...shared, rate: averagePacketRate, bitrate }
}

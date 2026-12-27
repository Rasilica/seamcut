import { ALL_FORMATS, BlobSource, Input, type BlobSourceOptions, type InputAudioTrack, type InputVideoTrack } from 'mediabunny'
import { codecNamed, type Codec } from './codec.ts'
import { CannotCut } from './errors.ts'
import { bytesOf } from './nal.ts'

/** A video that can be cut. */
export interface Cuttable {
  file: Blob
  input: Input
  video: InputVideoTrack
  audio: InputAudioTrack[]
  codec: Codec
  config: VideoDecoderConfig
}

/** Opens `file` and says why it cannot be cut, if so. */
export async function open(file: Blob, options?: Pick<BlobSourceOptions, 'handleUnhandledError'>): Promise<Cuttable> {
  const input = new Input({ source: new BlobSource(file, options), formats: ALL_FORMATS })
  try {
    const video = await input.getPrimaryVideoTrack()
    if (!video) throw new CannotCut('no-video', 'The file contains no video.')
    const codec = codecNamed(await video.getCodec())
    const config = await video.getDecoderConfig()
    if (!config?.description) throw new CannotCut('container', 'Only MP4, MOV and MKV files are supported.')
    codec.read(config.description)
    return { file, input, video, audio: await input.getAudioTracks(), codec, config }
  } catch (error) {
    input.dispose()
    throw error
  }
}

/** How the pictures of a video are stored and how they have to be turned and stretched to be shown. */
export interface Frame {
  readonly width: number
  readonly height: number
  /** The size with square pixels, before turning. */
  readonly squareWidth: number
  readonly squareHeight: number
  /** Clockwise, in degrees. */
  readonly rotation: number
  /** Left and right change places, after turning. */
  readonly isFlipped: boolean
  readonly primaries: string
  readonly transfer: string
  readonly matrix: string
  readonly isFullRange: boolean
}

/** The largest size of old television. */
const LARGEST_SD = { width: 1279, height: 576 }

export async function frameOf({ video, config }: Cuttable): Promise<Frame> {
  const [width, height] = [config.codedWidth!, config.codedHeight!]
  // What players assume when nothing is said.
  const usual = width > LARGEST_SD.width || height > LARGEST_SD.height ? 'bt709' : 'smpte170m'
  const { primaries, transfer, matrix, fullRange } = await video.getColorSpace()
  return {
    width,
    height,
    squareWidth: await video.getSquarePixelWidth(),
    squareHeight: await video.getSquarePixelHeight(),
    rotation: await video.getRotation(),
    isFlipped: await video.getFlip(),
    primaries: primaries ?? usual,
    transfer: transfer ?? usual,
    matrix: matrix ?? usual,
    isFullRange: fullRange ?? false,
  }
}

/**
 * What it takes to put pictures of one video into a track with those of another:
 * - 'same': nothing
 * - 'renumbered': other numbers for the parameter sets, while the pictures stay the same
 * - 'converted': encoding all of them again
 */
export type Fit = 'same' | 'renumbered' | 'converted'

export async function fitOf(source: Cuttable, target: Cuttable): Promise<Fit> {
  if (source === target) return 'same'
  const [mine, theirs] = await Promise.all([source, target].map(async one => {
    const { size, depth } = one.codec.read(one.config.description!)
    return JSON.stringify([one.codec.name, size, depth, await frameOf(one)])
  }))
  if (mine !== theirs) return 'converted'
  const [a, b] = [source, target].map(({ config }) => bytesOf(config.description!, 1)) as [Uint8Array, Uint8Array]
  return a.length === b.length && a.every((byte, i) => byte === b[i]) ? 'same' : 'renumbered'
}

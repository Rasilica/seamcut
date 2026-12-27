import type { Codec, ParameterSets, Shape } from './codec.ts'
import { makeCard, paintersFor, showsCard, type Painter } from './color.ts'
import { CannotCut } from './errors.ts'

/** Coded pictures to decode and encode again. */
export interface Job {
  config: VideoDecoderConfig
  chunks: AsyncIterable<EncodedVideoChunk>
  /** The times of the pictures to encode, in microseconds, each with the times at which it is shown then. */
  wanted: ReadonlyMap<number, readonly number[]>
  /** For pictures of another shape than the video that they go into. */
  painter?: Painter | undefined
  onPicture(data: Uint8Array, time: number, isKey: boolean): Promise<void>
}

export interface Order {
  codec: Codec
  /** Of the video that the new pictures have to look like. */
  config: VideoDecoderConfig
  /** The parameter sets that are in the new file already. */
  record: AllowSharedBufferSource
  shape: Shape
  bitrate: number
  rate: number
}

const LONGEST_QUEUE = 8
/** Seconds between complete pictures, where people can jump to quickly. */
const KEY_DISTANCE = 2
/** Milliseconds that an encoder may take for a queue of pictures. */
const LONGEST_WAIT = 5000
/** Bits for each color of what is drawn. */
const CARD_DEPTH = 8

/** Browsers may round the time of a picture anew at each step. No two pictures are as close as this. */
const ROUNDING = [0, 1, -1, 2, -2]
export const nearest = (time: number, times: Pick<ReadonlySet<number>, 'has'>): number | undefined =>
  ROUNDING.map(by => time + by).find(one => times.has(one))

/** One picture from an encoder, and the decoder record that goes with it. */
interface Encoded { data: Uint8Array; record: AllowSharedBufferSource }

/**
 * Finds settings that work, and encodes the card with them. What browsers say about themselves is not
 * enough: Safari does not take pictures with 10 bits, and on phones it can wait forever for a whole queue.
 */
async function chooseEncoder({ codec, config, shape, bitrate, rate }: Order): Promise<{ encoder: VideoEncoderConfig; card: Encoded }> {
  if (typeof VideoEncoder === 'undefined') throw new CannotCut('encoder', 'This browser cannot encode video.')
  for (const kind of codec.encoders(shape, config.codedWidth! * config.codedHeight! * rate)) {
    const encoder = {
      width: config.codedWidth!,
      height: config.codedHeight!,
      bitrate: Math.round(bitrate),
      framerate: rate,
      latencyMode: 'quality',
      ...kind,
    } as VideoEncoderConfig
    const answer = await VideoEncoder.isConfigSupported(encoder).catch(() => null)
    const card = answer?.supported ? await encodeCard(encoder, shape.depth, !!config.colorSpace?.fullRange).catch(() => null) : null
    if (card) return { encoder, card }
  }
  throw new CannotCut('encoder', 'This browser cannot encode pictures like the ones of this video.')
}

/** Encodes pictures of one video again, always with the same settings. */
export class Reencoder {
  readonly sets: ParameterSets
  private readonly config: VideoDecoderConfig
  private readonly encoder: VideoEncoderConfig
  private readonly painter: Painter

  private constructor(sets: ParameterSets, config: VideoDecoderConfig, encoder: VideoEncoderConfig, painter: Painter) {
    this.sets = sets
    this.config = config
    this.encoder = encoder
    this.painter = painter
  }

  static async create(order: Order): Promise<Reencoder> {
    const { encoder, card } = await chooseEncoder(order)
    const { codec, shape, record } = order
    checkShape(shape, codec.read(card.record))
    const sets = codec.combine(record, card.record, 'made')
    const config = { ...order.config, description: sets.own }
    for (const painter of paintersFor(shape.depth)) {
      if (await keepsColors(config, encoder, sets, painter, card.data, shape.depth)) return new Reencoder(sets, config, encoder, painter)
    }
    throw new CannotCut('colors', 'This browser changes the colors of this video.')
  }

  /** Whether the decoder squeezes the range of these pictures. */
  get isSqueezed(): boolean {
    return !!this.painter.isSqueezed
  }

  /** Whether the encoder stores the right numbers when it is given the drawn card, which is closed then. */
  async takesDrawn(card: VideoFrame): Promise<boolean> {
    try {
      const { data } = await encodeFirst(this.encoder, card)
      return !!(await showCard(this.config, this.sets, this.painter, data, CARD_DEPTH))
    } catch {
      return false
    } finally {
      card.close()
    }
  }

  async run({ config, chunks, wanted, painter = this.painter, onPicture }: Job): Promise<void> {
    const distance = Math.round(KEY_DISTANCE * this.encoder.framerate!)
    const times = new Set([...wanted.values()].flat())
    let failure: unknown
    const fail = (error: unknown) => { failure ??= error }
    let given = 0
    let written = 0
    let writing: Promise<void> = Promise.resolve()
    let painting: Promise<void> = Promise.resolve()

    const encoder = new VideoEncoder({
      output: chunk => {
        const data = bytesOf(chunk)
        const time = nearest(chunk.timestamp, times)
        if (time === undefined) return fail(new Error(`The browser encoded a picture for ${chunk.timestamp}, where there is none.`))
        writing = writing.then(() => onPicture(data, time, chunk.type === 'key')).then(() => { written++ }).catch(fail)
      },
      error: fail,
    })
    const paint = async (frame: VideoFrame) => {
      const found = nearest(frame.timestamp, wanted)
      if (failure || found === undefined) return
      for (const time of wanted.get(found)!) {
        const painted = await painter.paint(frame, time)
        encoder.encode(painted, { keyFrame: given++ % distance === 0 })
        if (painted !== frame) painted.close()
      }
    }
    const decoder = new VideoDecoder({
      output: frame => { painting = painting.then(() => paint(frame)).catch(fail).finally(() => frame.close()) },
      error: fail,
    })
    const isReady = () => !!failure || (decoder.decodeQueueSize < LONGEST_QUEUE && encoder.encodeQueueSize < LONGEST_QUEUE)
    try {
      encoder.configure(this.encoder)
      decoder.configure({ ...config, ...painter.decoder })
      for await (const chunk of chunks) {
        decoder.decode(chunk)
        while (!isReady()) await new Promise(resolve => setTimeout(resolve, 1))
        if (failure) break
      }
      if (!failure) await decoder.flush()
      await painting
      if (!failure) await encoder.flush()
      await writing
    } catch (error) {
      fail(error)
    } finally {
      if (decoder.state !== 'closed') decoder.close()
      if (encoder.state !== 'closed') encoder.close()
      painter.close?.()
    }
    if (failure) throw failure
    if (written !== times.size) throw new Error(`The browser lost ${times.size - written} pictures while encoding.`)
  }
}

function bytesOf(chunk: EncodedVideoChunk): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(chunk.byteLength)
  chunk.copyTo(data)
  return data
}

function checkShape(source: Shape, made: Shape): void {
  if (source.size !== made.size || source.depth !== made.depth) throw new CannotCut('encoder', 'This browser encodes pictures in a shape that does not fit this video.')
}

async function encodeCard(encoder: VideoEncoderConfig, depth: number, fullRange: boolean): Promise<Encoded> {
  const card = makeCard(encoder.width, encoder.height, depth, fullRange)
  return encodeFirst(encoder, card, LONGEST_QUEUE).finally(() => card.close())
}

/** Decodes a coded card like the video, paints it, and does all of it again as cutting would. */
async function keepsColors(
  config: VideoDecoderConfig, encoder: VideoEncoderConfig, sets: ParameterSets, painter: Painter, card: Uint8Array, depth: number,
): Promise<boolean> {
  try {
    const again = await showCard(config, sets, painter, card, depth, painted => encodeFirst(encoder, painted))
    return !!again && !!(await showCard(config, sets, painter, again.data, depth))
  } catch {
    return false // This way of decoding is not there. The next one may be.
  }
}

/** Decodes and paints a coded card. Returns null if its colors are wrong, or else what `use` makes of it. */
async function showCard<T = true>(
  config: VideoDecoderConfig, sets: ParameterSets, painter: Painter, data: Uint8Array, depth: number,
  use: (painted: VideoFrame) => Promise<T> = async () => true as T,
): Promise<T | null> {
  const chunk = new EncodedVideoChunk({ type: 'key', timestamp: 0, data: sets.convert(data) as BufferSource })
  const frame = await decodeOne({ ...config, ...painter.decoder }, chunk)
  try {
    const painted = await painter.paint(frame)
    const made = (await showsCard(painted, depth, !!config.colorSpace?.fullRange)) ? await use(painted) : null
    if (painted !== frame) painted.close()
    return made
  } finally {
    frame.close()
  }
}

/** Encodes `frame` as often as given, and returns the first result. */
async function encodeFirst(config: VideoEncoderConfig, frame: VideoFrame, count = 1): Promise<Encoded> {
  let failure: unknown
  let data: Uint8Array | undefined
  let record: AllowSharedBufferSource | undefined
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      data ??= bytesOf(chunk)
      record ??= meta?.decoderConfig?.description
    },
    error: error => { failure = error },
  })
  try {
    encoder.configure(config)
    for (let i = 0; i < count; i++) {
      const one = new VideoFrame(frame, { timestamp: (i * 1e6) / (config.framerate ?? 30) })
      encoder.encode(one, { keyFrame: i === 0 })
      one.close()
    }
    await Promise.race([encoder.flush(), new Promise((_, reject) => setTimeout(reject, LONGEST_WAIT, new Error('The encoder does not answer.')))])
  } catch (error) {
    failure ??= error
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
  if (failure || !data || !record) throw failure ?? new Error('This browser did not encode a picture.')
  return { data, record }
}

async function decodeOne(config: VideoDecoderConfig, chunk: EncodedVideoChunk): Promise<VideoFrame> {
  let failure: unknown
  let frame: VideoFrame | undefined
  const decoder = new VideoDecoder({
    output: one => {
      frame?.close()
      frame = one
    },
    error: error => { failure = error },
  })
  try {
    decoder.configure(config)
    decoder.decode(chunk)
    await decoder.flush()
  } catch (error) {
    failure ??= error
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
  if (frame && !failure) return frame
  frame?.close()
  throw failure ?? new Error('This browser cannot decode the video.')
}

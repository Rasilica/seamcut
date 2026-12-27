// Some browsers change the numbers behind the colors while they decode: they squeeze the full range
// into the limited one, or hand out RGB. Pictures that are encoded again would then look different from
// their neighbors. A card with known colors shows which way of painting brings them through unchanged.

import { drawCaptions, type Caption } from './captions.ts'
import type { Frame } from './source.ts'

/** A way to get from a decoded picture to one that can be encoded with the same colors. */
export interface Painter {
  readonly decoder: Pick<VideoDecoderConfig, 'hardwareAcceleration' | 'colorSpace'>
  /** Whether it has to undo what is said of `SQUEEZED_RANGE`. */
  readonly isSqueezed?: boolean
  /** Returns `frame` itself or a new one, to be shown at `time` in microseconds. */
  paint(frame: VideoFrame, time?: number): Promise<VideoFrame>
  close?(): void
}

/** What a picture looks like, and whether the decoder squeezes its range. */
export interface Drawable extends Frame { readonly isSqueezed?: boolean }

type Color = readonly [y: number, u: number, v: number]

const CARD: readonly Color[] = [
  [80, 128, 128], [180, 128, 128], [110, 150, 110], [110, 110, 150],
  [140, 145, 145], [140, 110, 115], [90, 140, 120], [200, 120, 130],
]
const FULL_CARD: readonly Color[] = [[8, 128, 128], [247, 128, 128], ...CARD.slice(2)]
const LARGEST_DIFFERENCE = 3
/** Beyond the edges of every picture. */
const FAR = 1e5
const LIMITED: VideoColorSpaceInit = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }

const unchanged = async (frame: VideoFrame): Promise<VideoFrame> => frame

/** How much red and blue count towards brightness. */
interface Matrix { red: number; blue: number }
/** What is stored for black, and how far brightness and color reach in relation to RGB. */
interface Range { black: number; light: number; color: number }

const BT709: Matrix = { red: 0.2126, blue: 0.0722 }
const BT601: Matrix = { red: 0.299, blue: 0.114 }
const BT2020: Matrix = { red: 0.2627, blue: 0.0593 }
const MATRICES: Record<string, Matrix> = { smpte170m: BT601, bt470bg: BT601, 'bt2020-ncl': BT2020 }
const LIMITED_RANGE: Range = { black: 16, light: 219 / 255, color: 224 / 255 }
const FULL_RANGE: Range = { black: 0, light: 1, color: 1 }
/** Firefox on a Mac squeezes the full range into the limited one and then takes it for full. */
const SQUEEZED_RANGE: Range = { black: (-16 * 255) / 219, light: 255 / 219, color: 255 / 224 }
/** Undoes it for a picture that is drawn, without cutting anything off on the way. */
const WIDEN = 'contrast(1.1435) brightness(1.01828)'

/** Memory that is used again for every picture, as browsers are slow to give it back. */
class Scratch {
  private readonly buffers = new Map<string, ArrayBuffer>()
  take(use: string, size: number): ArrayBuffer {
    const kept = this.buffers.get(use)
    if (kept?.byteLength === size) return kept
    const buffer = new ArrayBuffer(size)
    this.buffers.set(use, buffer)
    return buffer
  }
}

function fromRgb(matrix: Matrix, range: Range): Painter {
  const scratch = new Scratch()
  return { decoder: {}, isSqueezed: range === SQUEEZED_RANGE, paint: async frame => paintRgb(await readRgb(frame, scratch), frame.timestamp, matrix, range, scratch) }
}

const colorsOf = ({ matrix, isFullRange }: Frame): [Matrix, Range] => [MATRICES[matrix] ?? BT709, isFullRange ? FULL_RANGE : LIMITED_RANGE]

/** The card, drawn with the RGB colors that a video like `to` stores as the numbers on the card. */
export function drawCard(to: Frame): VideoFrame {
  const { width, height } = to
  const colors = to.isFullRange ? FULL_CARD : CARD
  const [{ red, blue }, { black, light, color }] = colorsOf(to)
  const pen = new OffscreenCanvas(width, height).getContext('2d', { alpha: false })!
  for (const [i, [y, u, v]] of colors.entries()) {
    const brightness = (y - black) / light
    const b = brightness + ((u - 128) * 2 * (1 - blue)) / color
    const r = brightness + ((v - 128) * 2 * (1 - red)) / color
    const g = (brightness - red * r - blue * b) / (1 - red - blue)
    pen.fillStyle = `rgb(${[r, g, b].map(Math.round).join()})`
    pen.fillRect(Math.floor((i * width) / colors.length), 0, Math.ceil(width / colors.length), height)
  }
  return new VideoFrame(pen.canvas, { timestamp: 0 })
}

const HDR_TRANSFERS = ['pq', 'hlg', 'smpte2084', 'arib-std-b67']

/**
 * What to tell a decoder about the colors of a video whose pictures are drawn. Browsers adapt what they
 * draw to the canvas, which makes dark pictures brighter, and they guess differently when a video says
 * nothing. So everything is said, and as if the video were made for a canvas. Only HDR has to be adapted.
 * shortcut: other primaries than BT.709 in the target are not converted to, until someone sees a difference.
 */
export function drawnAs(from: Frame, to: Frame): Pick<VideoDecoderConfig, 'colorSpace'> {
  if (HDR_TRANSFERS.includes(from.transfer)) return {}
  const primaries = to.primaries === 'bt709' ? from.primaries : 'bt709'
  return { colorSpace: { primaries, transfer: 'iec61966-2-1', matrix: from.matrix, fullRange: from.isFullRange } as VideoColorSpaceInit }
}

/**
 * `frame` itself, or a copy if the decoder did not listen: Chrome's on a Mac guesses when a video says
 * nothing. Safari's changes the numbers and the range, and is right about what it then says.
 */
async function withColors(frame: VideoFrame, colorSpace: VideoColorSpaceInit | undefined): Promise<VideoFrame> {
  const { format, timestamp, visibleRect } = frame
  const matrixOf = (space: VideoColorSpaceInit) => MATRICES[space.matrix ?? ''] ?? BT709
  const isStored = !!colorSpace && (format === 'NV12' || format === 'I420') && frame.colorSpace.fullRange === colorSpace.fullRange
  if (!isStored || matrixOf(frame.colorSpace) === matrixOf(colorSpace)) return frame
  const data = new Uint8Array(frame.allocationSize())
  const layout = await frame.copyTo(data)
  return new VideoFrame(data, { format, codedWidth: visibleRect!.width, codedHeight: visibleRect!.height, timestamp, layout, colorSpace })
}

/**
 * Draws pictures of any video so that they can stand between those of a video like `to`. If `isDirect`,
 * the encoder gets them as they are drawn. That is several times as fast, but only some browsers then
 * store the right colors.
 */
export class Easel {
  readonly to: Frame
  private readonly isDirect: boolean
  private readonly pen: OffscreenCanvasRenderingContext2D
  private readonly scratch = new Scratch()

  constructor(to: Frame, isDirect: boolean) {
    this.to = to
    this.isDirect = isDirect
    this.pen = new OffscreenCanvas(to.width, to.height).getContext('2d', { alpha: false })!
    this.pen.imageSmoothingQuality = 'high'
  }

  clear(): void {
    this.pen.resetTransform()
    this.pen.globalAlpha = 1
    this.pen.fillRect(0, 0, this.to.width, this.to.height)
  }

  /**
   * Lays a picture over what is there, with its black bars. If `level` is below 1, what is there shines
   * through. Its decoder has to know how it is `drawnAs`. Safari can only lay pictures over each other,
   * and not add their light up.
   */
  async lay(frame: VideoFrame, from: Drawable, level = 1): Promise<void> {
    const drawn = await withColors(frame, drawnAs(from, this.to).colorSpace)
    const place = [-from.squareWidth / 2, -from.squareHeight / 2, from.squareWidth, from.squareHeight] as const
    this.pen.globalAlpha = level
    fit(this.pen, from, this.to)
    this.pen.beginPath()
    this.pen.rect(-FAR, -FAR, 2 * FAR, 2 * FAR)
    this.pen.rect(...place)
    this.pen.fill('evenodd')
    if (from.isSqueezed) this.pen.filter = WIDEN
    this.pen.drawImage(drawn, ...place)
    this.pen.filter = 'none'
    if (drawn !== frame) drawn.close()
  }

  /** Writes over what is there, upright for those who see the video. */
  write(captions: readonly Caption[], level = 1): void {
    const [width, height] = shownSize(this.to)
    face(this.pen, this.to)
    this.pen.translate(-width / 2, -height / 2)
    drawCaptions(this.pen, width, height, captions, level)
  }

  /** What is there now, as a picture for `time` in microseconds. */
  finish(time: number): VideoFrame {
    const { width, height } = this.to
    if (this.isDirect) return new VideoFrame(this.pen.canvas, { timestamp: time })
    const { data } = this.pen.getImageData(0, 0, width, height)
    return paintRgb({ data, offset: 0, stride: width * 4, isBlueFirst: false, width, height }, time, ...colorsOf(this.to), this.scratch)
  }
}

/** Width and height with square pixels and after turning. */
export const shownSize = ({ rotation, squareWidth, squareHeight }: Frame): [number, number] =>
  rotation % 180 === 0 ? [squareWidth, squareHeight] : [squareHeight, squareWidth]

const turn = (pen: OffscreenCanvasRenderingContext2D, degrees: number): void => pen.rotate((degrees * Math.PI) / 180)

/** Puts the pen into the middle of a picture as it is shown, by undoing what the player will do. */
function face(pen: OffscreenCanvasRenderingContext2D, to: Frame): void {
  pen.resetTransform()
  pen.translate(to.width / 2, to.height / 2)
  pen.scale(to.width / to.squareWidth, to.height / to.squareHeight)
  turn(pen, -to.rotation)
  if (to.isFlipped) pen.scale(-1, 1)
}

/** Makes pictures as large as they fit into the shape of `to`, and turns and flips them as the source says. */
function fit(pen: OffscreenCanvasRenderingContext2D, from: Frame, to: Frame): void {
  const [[fromWidth, fromHeight], [toWidth, toHeight]] = [shownSize(from), shownSize(to)]
  const scale = Math.min(toWidth / fromWidth, toHeight / fromHeight)
  face(pen, to)
  pen.scale(scale, scale)
  if (from.isFlipped) pen.scale(-1, 1)
  turn(pen, from.rotation)
}

export const converterOf = (from: Drawable, easel: Easel): Painter => ({
  decoder: drawnAs(from, easel.to),
  async paint(frame, time = frame.timestamp) {
    easel.clear()
    await easel.lay(frame, from)
    return easel.finish(time)
  },
})

const UNCHANGED: readonly Painter[] = [
  { decoder: {}, paint: unchanged },
  { decoder: { hardwareAcceleration: 'prefer-software' }, paint: unchanged },
]

const VIDEO_LUMA = Uint8Array.from({ length: 256 }, (_, y) => Math.round(16 + y * 219 / 255))
const VIDEO_CHROMA = Uint8Array.from({ length: 256 }, (_, c) => Math.round(128 + (c - 128) * 224 / 255))

// Safari can expand YUV to full range. Passing it through RGB clips saturated colors.
async function restoreRange(frame: VideoFrame, scratch: Scratch): Promise<VideoFrame> {
  const { format, timestamp } = frame
  if ((format !== 'NV12' && format !== 'I420') || !frame.colorSpace.fullRange) return frame
  const { width, height } = frame.visibleRect!
  const data = new Uint8Array(scratch.take('yuv', frame.allocationSize()))
  const layout = await frame.copyTo(data)
  for (const [plane, { offset, stride }] of layout.entries()) {
    const table = plane === 0 ? VIDEO_LUMA : VIDEO_CHROMA
    const columns = plane === 0 ? width : Math.ceil(width / 2) * (format === 'NV12' ? 2 : 1)
    const rows = plane === 0 ? height : Math.ceil(height / 2)
    for (let y = 0, start = offset; y < rows; y++, start += stride) {
      for (let i = start; i < start + columns; i++) data[i] = table[data[i]!]!
    }
  }
  return new VideoFrame(data, { format, codedWidth: width, codedHeight: height, timestamp, layout, colorSpace: LIMITED })
}

/** Safari encodes the frames of its own decoder with four times too much red if they have 10 bits, but not a copy. */
const COPY: Painter = { decoder: {}, paint: copyDeep }

/** In the order they are tried: the cheapest and most exact first. RGB is only there with 8 bits. */
export function paintersFor(depth: number): readonly Painter[] {
  if (depth > 8) return [...UNCHANGED, COPY]
  const scratch = new Scratch()
  return [
    ...UNCHANGED,
    { decoder: {}, paint: frame => restoreRange(frame, scratch) },
    ...[LIMITED_RANGE, FULL_RANGE, SQUEEZED_RANGE].flatMap(range => [fromRgb(BT709, range), fromRgb(BT601, range)]),
  ]
}

async function copyDeep(frame: VideoFrame): Promise<VideoFrame> {
  const { width, height } = frame.visibleRect!
  const [halfWidth, halfHeight] = [Math.ceil(width / 2), Math.ceil(height / 2)]
  const data = new Uint16Array(width * height + 2 * halfWidth * halfHeight)
  const layout = [
    { offset: 0, stride: width * 2 },
    { offset: width * height * 2, stride: halfWidth * 2 },
    { offset: (width * height + halfWidth * halfHeight) * 2, stride: halfWidth * 2 },
  ]
  await frame.copyTo(data, { layout })
  return limitedFrame(data, width, height, frame.timestamp)
}

/** The encoder is told that everything is of limited range, as it then leaves the numbers alone. */
function limitedFrame(data: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>, width: number, height: number, timestamp: number): VideoFrame {
  const format = (data instanceof Uint16Array ? 'I420P10' : 'I420') as VideoPixelFormat
  return new VideoFrame(data, { format, codedWidth: width, codedHeight: height, timestamp, colorSpace: LIMITED })
}

export function makeCard(width: number, height: number, depth: number, fullRange = false): VideoFrame {
  const colors = fullRange ? FULL_CARD : CARD
  const half = { width: Math.ceil(width / 2), height: Math.ceil(height / 2) }
  const size = width * height + 2 * half.width * half.height
  const data = depth > 8 ? new Uint16Array(size) : new Uint8Array(size)
  const unit = 2 ** (depth - 8)
  const at = (x: number, size: number) => colors[Math.floor((x * colors.length) / size)]!
  for (let x = 0; x < width; x++) data[x] = at(x, width)[0] * unit
  for (let y = 1; y < height; y++) data.copyWithin(y * width, 0, width)
  for (const [plane, start] of [[1, width * height], [2, width * height + half.width * half.height]] as const) {
    for (let x = 0; x < half.width; x++) data[start + x] = at(x, half.width)[plane] * unit
    for (let y = 1; y < half.height; y++) data.copyWithin(start + y * half.width, start, start + half.width)
  }
  return limitedFrame(data, width, height, 0)
}

/** Whether `frame` still shows the card, by the numbers it is stored with. */
export async function showsCard(frame: VideoFrame, depth: number, fullRange = false): Promise<boolean> {
  const colors = fullRange ? FULL_CARD : CARD
  const format: string | null = frame.format
  if (depth > 8 ? format !== 'I420P10' : format !== 'I420' && format !== 'NV12') return false
  const bytes = new ArrayBuffer(frame.allocationSize())
  const size = depth > 8 ? 2 : 1
  const planes = (await frame.copyTo(bytes)).map(({ offset, stride }) => ({ offset: offset / size, stride: stride / size }))
  const data = depth > 8 ? new Uint16Array(bytes) : new Uint8Array(bytes)
  const unit = 2 ** (depth - 8)
  const { width, height } = frame.visibleRect!
  const row = height >> 1
  return colors.every((color, i) => {
    const x = Math.floor(((i + 0.5) * width) / colors.length)
    const chroma = (plane: 1 | 2) => {
      if (format === 'NV12') return data[planes[1]!.offset + (row >> 1) * planes[1]!.stride + (x >> 1) * 2 + plane - 1]
      return data[planes[plane]!.offset + (row >> 1) * planes[plane]!.stride + (x >> 1)]
    }
    const found = [data[planes[0]!.offset + row * planes[0]!.stride + x], chroma(1), chroma(2)]
    return color.every((value, plane) => Math.abs(value - (found[plane] ?? -99) / unit) <= LARGEST_DIFFERENCE)
  })
}

interface Rgb {
  width: number
  height: number
  data: Uint8Array | Uint8ClampedArray
  offset: number
  stride: number
  isBlueFirst: boolean
}

async function readRgb(frame: VideoFrame, scratch: Scratch): Promise<Rgb> {
  const { width, height } = frame.visibleRect!
  if (frame.format && /^(RGB|BGR)[AX]$/.test(frame.format)) {
    const data = new Uint8Array(scratch.take('rgb', frame.allocationSize()))
    const [plane] = await frame.copyTo(data)
    return { data, offset: plane!.offset, stride: plane!.stride, isBlueFirst: frame.format.startsWith('B'), width, height }
  }
  const canvas = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
  canvas.drawImage(frame, 0, 0, width, height)
  return { data: canvas.getImageData(0, 0, width, height).data, offset: 0, stride: width * 4, isBlueFirst: false, width, height }
}

/** Turns RGB back into the brightness and color that the video stores. */
function paintRgb(
  { data, offset, stride, isBlueFirst, width, height }: Rgb, timestamp: number, { red, blue }: Matrix, { black, light, color }: Range, scratch: Scratch,
): VideoFrame {
  const [r, b] = isBlueFirst ? [2, 0] : [0, 2]
  const green = 1 - red - blue
  const halfWidth = width >> 1
  const out = new Uint8ClampedArray(scratch.take('yuv', width * height + 2 * halfWidth * (height >> 1)))
  const uAt = width * height
  const vAt = uAt + halfWidth * (height >> 1)
  for (let y = 0; y < height; y += 2) {
    const from = offset + y * stride
    for (let x = 0; x < width; x += 2) {
      let reds = 0
      let greens = 0
      let blues = 0
      for (let i = 0; i < 4; i++) {
        const at = from + (i >> 1) * stride + (x + (i & 1)) * 4
        const [cr, cg, cb] = [data[at + r]!, data[at + 1]!, data[at + b]!]
        reds += cr
        greens += cg
        blues += cb
        out[(y + (i >> 1)) * width + x + (i & 1)] = black + light * (red * cr + green * cg + blue * cb)
      }
      const brightness = red * reds + green * greens + blue * blues
      const at = (y >> 1) * halfWidth + (x >> 1)
      out[uAt + at] = 128 + (color * (blues - brightness)) / (8 * (1 - blue))
      out[vAt + at] = 128 + (color * (reds - brightness)) / (8 * (1 - red))
    }
  }
  return limitedFrame(new Uint8Array(out.buffer), width, height, timestamp)
}

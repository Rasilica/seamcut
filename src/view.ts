import { active, type AudioFx } from './audiofx.ts'
import { masked, type Mask } from './mask.ts'
import { graded, type Grade } from './grade.ts'

export interface OutputSettings {
  readonly edge: 0 | 640 | 1280 | 1920 | 3840
  readonly fps: 0 | 24 | 25 | 30 | 50 | 60
  readonly quality: 'auto' | 'compact' | 'high' | '2' | '5' | '10' | '20'
}

export const automatic: OutputSettings = { edge: 0, fps: 0, quality: 'auto' }

export function exporting(settings: OutputSettings = automatic): boolean {
  if (!settings || ![0, 640, 1280, 1920, 3840].includes(settings.edge) ||
    ![0, 24, 25, 30, 50, 60].includes(settings.fps) || !['auto', 'compact', 'high', '2', '5', '10', '20'].includes(settings.quality)) {
    throw new RangeError('Invalid export settings')
  }
  return !!settings.edge || !!settings.fps || settings.quality !== 'auto'
}

/** The MP4 clock uses the pre-process frame rate, so it must also represent every output tick. */
export function cadence(fps: number, speed: number) {
  const factor = Number.isInteger(speed) ? 1 : 2
  return fps ? { rate: fps * factor, stride: speed * factor } : { rate: undefined, stride: 1 }
}

export interface View {
  readonly output?: OutputSettings
  readonly masks?: readonly Mask[]
  readonly audio?: AudioFx
  readonly grade?: Grade
  readonly speed: number
  readonly rotate: 0 | 90 | 180 | 270
  readonly ratio: 'original' | 'portrait' | 'square' | 'landscape'
  readonly zoom: number
  readonly x: number
  readonly y: number
}

export const original: View = { speed: 1, rotate: 0, ratio: 'original', zoom: 1, x: 0, y: 0 }

export function checked(view: View): View {
  const { speed, rotate, ratio, zoom, x, y } = view
  if (![0.5, 1, 1.5, 2].includes(speed) || ![0, 90, 180, 270].includes(rotate)
    || !['original', 'portrait', 'square', 'landscape'].includes(ratio)
    || ![zoom, x, y].every(Number.isFinite) || zoom < 1 || zoom > 3 || Math.abs(x) > 100 || Math.abs(y) > 100) {
    throw new RangeError('Invalid output settings')
  }
  graded(view.grade)
  active(view.audio)
  masked(view.masks)
  exporting(view.output)
  return view
}

export const changed = (view: View): boolean =>
  exporting(view.output) || masked(view.masks) || graded(view.grade) || view.speed !== 1 || view.rotate !== 0 || view.ratio !== 'original' || view.zoom !== 1

/** Coordinates after rotation. Slide through the unused space without exposing an edge. */
export function framing(sourceWidth: number, sourceHeight: number, view: View) {
  const { rotate, ratio, zoom, x, y } = checked(view)
  const [w, h] = rotate % 180 ? [sourceHeight, sourceWidth] : [sourceWidth, sourceHeight]
  const long = Math.max(w, h)
  const unit = Math.max(2, Math.round(long / 32) * 2)
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const [width, height] = ratio === 'portrait' ? [9 * unit, 16 * unit]
    : ratio === 'landscape' ? [16 * unit, 9 * unit]
    : ratio === 'square' ? [even(Math.min(w, h)), even(Math.min(w, h))] : [even(w), even(h)]
  const scale = Math.min(w / width, h / height) / zoom
  const cw = Math.max(1, Math.round(width * scale))
  const ch = Math.max(1, Math.round(height * scale))
  const left = Math.round((w - cw) * (x + 100) / 200)
  const top = Math.round((h - ch) * (y + 100) / 200)
  const edge = view.output?.edge
  const factor = edge ? edge / Math.max(width, height) : 1
  return { width: even(width * factor), height: even(height * factor), crop: { left, top, width: cw, height: ch }, w, h }
}

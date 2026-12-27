export type Chroma = 'green' | 'blue'

export interface Mask {
  readonly kind: 'mosaic' | 'blur'
  readonly at: number
  readonly duration: number
  readonly width: number
  readonly height: number
  readonly x: number
  readonly y: number
  readonly strength: number
}

export function masked(masks: readonly Mask[] = []): boolean {
  if (!Array.isArray(masks) || masks.length > 32) throw new RangeError('Invalid regions')
  for (const { kind, at, duration, width, height, x, y, strength } of masks) {
    if (!['mosaic', 'blur'].includes(kind) || ![at, duration, width, height, x, y, strength].every(Number.isFinite)
      || at < 0 || duration <= 0 || width < 1 || width > 100 || height < 1 || height > 100
      || x < 0 || x > 100 || y < 0 || y > 100 || strength < 1 || strength > 10) {
      throw new RangeError('Invalid region')
    }
  }
  return masks.length > 0
}

export const visibleAt = (mask: Mask, time: number) => time >= mask.at && time < mask.at + mask.duration

export function rectangle(mask: Mask, w: number, h: number): [number, number, number, number] {
  const width = Math.max(1, Math.round(mask.width * w / 100)), height = Math.max(1, Math.round(mask.height * h / 100))
  return [Math.round((w - width) * mask.x / 100), Math.round((h - height) * mask.y / 100), width, height]
}

export function keyPixels(data: Uint8ClampedArray, color: Chroma): void {
  const key = color === 'green' ? 1 : 2
  for (let i = 0; i < data.length; i += 4) {
    const excess = data[i + key]! - Math.max(data[i]!, data[i + 3 - key]!)
    data[i + 3] = data[i + 3]! * Math.max(0, Math.min(1, (90 - excess) / 70))
  }
}

/** Running sums bound the work per pixel even with a wide blur. */
function soften(data: Uint8ClampedArray, width: number, height: number, radius: number): void {
  const line = new Uint8ClampedArray(Math.max(width, height) * 4)
  function pass(lines: number, length: number, stride: number, step: number) {
    for (let i = 0; i < lines; i++) {
      const start = i * stride
      for (let channel = 0; channel < 3; channel++) {
        let sum = 0, left = 0, right = 0
        for (let p = 0; p < length; p++) {
          while (right <= p + radius && right < length) sum += data[start + step * right++ + channel]!
          if (left < p - radius) sum -= data[start + step * left++ + channel]!
          line[p * 4 + channel] = sum / (right - left)
        }
        for (let p = 0; p < length; p++) data[start + step * p + channel] = line[p * 4 + channel]!
      }
    }
  }
  pass(height, width, width * 4, 4)
  pass(width, height, 4, width * 4)
}

export function applyMask(data: Uint8ClampedArray, w: number, h: number, kind: Mask['kind'], size: number): void {
  if (!Number.isInteger(size) || size <= 0) throw new RangeError('Invalid mask size')
  if (kind === 'blur') return soften(data, w, h, size)
  for (let top = 0; top < h; top += size) {
    for (let left = 0; left < w; left += size) {
      const right = Math.min(w, left + size), bottom = Math.min(h, top + size)
      for (let channel = 0; channel < 3; channel++) {
        let sum = 0
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) sum += data[4 * (y * w + x) + channel]!
        const average = sum / ((bottom - top) * (right - left))
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) data[4 * (y * w + x) + channel] = average
      }
    }
  }
}

export function obscure(pen: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, masks: readonly Mask[], time: number): void {
  const { width, height } = pen.canvas
  for (const mask of masks) {
    if (!visibleAt(mask, time)) continue
    const [x, y, w, h] = rectangle(mask, width, height)
    const pixels = pen.getImageData(x, y, w, h)
    applyMask(pixels.data, w, h, mask.kind, Math.max(2, Math.round(Math.max(width, height) * mask.strength / 200)))
    pen.putImageData(pixels, x, y)
  }
}

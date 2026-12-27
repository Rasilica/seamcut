export interface Grade {
  readonly brightness: number
  readonly contrast: number
  readonly saturation: number
  readonly warmth: number
}

export const neutral: Grade = { brightness: 0, contrast: 0, saturation: 0, warmth: 0 }

export function graded(grade: Grade = neutral): boolean {
  const values = grade && [grade.brightness, grade.contrast, grade.saturation, grade.warmth]
  if (!values || !values.every(value => Number.isFinite(value) && Math.abs(value) <= 100)) {
    throw new RangeError('Invalid color adjustment')
  }
  return values.some(value => value !== 0)
}

/** SVG and the worker use the same sRGB transform, with offsets in units of white. */
export function matrix(grade: Grade = neutral) {
  if (!graded(grade)) return null
  const light = 1 + grade.brightness / 100
  const contrast = 1 + grade.contrast / 100
  const saturation = 1 + grade.saturation / 100
  const warmth = grade.warmth / 300
  const luma = [0.2126, 0.7152, 0.0722]
  const row = (channel: number, tint: number) => [
    ...luma.map((weight, i) => ((i === channel ? saturation : 0) + weight * (1 - saturation)) * light * contrast * tint),
    0, (1 - contrast) * 0.5 * tint,
  ]
  return [...row(0, 1 + warmth), ...row(1, 1), ...row(2, 1 - warmth), 0, 0, 0, 1, 0]
}

export function applyGrade(data: Uint8ClampedArray, m: readonly number[]): void {
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!
    data[i] = r * m[0]! + g * m[1]! + b * m[2]! + 255 * m[4]!
    data[i + 1] = r * m[5]! + g * m[6]! + b * m[7]! + 255 * m[9]!
    data[i + 2] = r * m[10]! + g * m[11]! + b * m[12]! + 255 * m[14]!
  }
}

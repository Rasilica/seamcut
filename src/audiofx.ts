/** Optional processing of the first original audio track, before adding background sound. */
export interface AudioFx {
  readonly gate: boolean
  readonly normalize: boolean
  readonly duck: boolean
}

export function active(fx?: AudioFx): fx is AudioFx {
  if (fx === undefined) return false
  if (!fx || typeof fx !== 'object' || Object.keys(fx).length !== 3
    || [fx.gate, fx.normalize, fx.duck].some(value => typeof value !== 'boolean')) {
    throw new RangeError('Invalid audio settings')
  }
  return fx.gate || fx.normalize || fx.duck
}

/** Measure without buffering the decoded track. Do not amplify near silence. */
export async function peakGain(blocks: AsyncIterable<Float32Array> | Iterable<Float32Array>): Promise<number> {
  let peak = 0
  for await (const block of blocks) for (const value of block) peak = Math.max(peak, Math.abs(value))
  return peak < .005 ? 1 : Math.min(8, .89 / peak)
}

export const limit = (value: number) => Math.max(-1, Math.min(1, value))

/** Follow 10 ms RMS across channels. Smooth gain changes per frame, including across blocks. */
export function envelopes(fx: AudioFx, rate: number, channels: number, gain: number) {
  const window = Math.max(1, Math.round(rate * .01)) * channels
  const open = 1 - Math.exp(-1 / (rate * .003))
  const close = 1 - Math.exp(-1 / (rate * .08))
  const lower = 1 - Math.exp(-1 / (rate * .02))
  const recover = 1 - Math.exp(-1 / (rate * .2))
  let gate = 1, duck = 1
  return (original: Float32Array, background: Float32Array) => {
    const result = new Float32Array(original.length)
    for (let start = 0; start < original.length; start += window) {
      const end = Math.min(start + window, original.length)
      let energy = 0
      for (let i = start; i < end; i++) energy += original[i]! ** 2
      const rms = Math.sqrt(energy / (end - start))
      const target = fx.gate && rms < .008 ? .04 : 1
      const backing = fx.duck && rms >= .02 ? .25 : 1
      for (let i = start; i < end; i += channels) {
        gate += (target - gate) * (target > gate ? open : close)
        duck += (backing - duck) * (backing < duck ? lower : recover)
        for (let j = i; j < i + channels; j++) {
          result[j] = limit(original[j]! * gain * gate + background[j]! * duck)
        }
      }
    }
    return result
  }
}

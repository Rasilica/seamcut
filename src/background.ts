import {
  ALL_FORMATS, AudioSample, AudioSampleSource, BlobSource, BufferTarget, Input, Mp4OutputFormat, Output,
  type InputAudioTrack,
} from 'mediabunny'
import { limited, placed, type Placed } from './effects.ts'
import { CannotCut } from './errors.ts'

/** Additional sound, starting at `at` seconds in the finished video. */
export interface Background {
  readonly file: Blob
  readonly at: number
  readonly volume: number
  /** Seconds to skip at the start of the file, and how much to use after that. */
  readonly offset?: number
  readonly duration?: number
}

export interface Backing extends Placed {
  readonly track: InputAudioTrack
}

export async function audioOf(input: Input): Promise<InputAudioTrack> {
  const track = await input.getPrimaryAudioTrack()
  if (!track || !(await track.canDecode())) throw new CannotCut('sound', 'Cannot read this audio file.')
  return track
}

export function activeSounds<T extends Omit<Background, 'file'>>(sounds: readonly T[], end: number): T[] {
  for (const { at, volume, offset = 0, duration } of sounds) {
    if (!Number.isFinite(offset) || offset < 0 || (duration !== undefined && (!Number.isFinite(duration) || duration <= 0))) {
      throw new RangeError('Invalid background trim.')
    }
    if (!Number.isFinite(at) || at < 0 || !Number.isFinite(volume) || volume < 0 || volume > 2) throw new RangeError('Invalid background start or volume.')
  }
  return sounds.filter(({ at, volume }) => at < end && volume > 0)
}

/** Keep the inputs alive until the last block has been mixed. */
export class BackgroundFiles {
  private readonly inputs = new Map<Blob, Input>()

  private open(file: Blob): Input {
    const found = this.inputs.get(file)
    if (found) return found
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
    this.inputs.set(file, input)
    return input
  }

  async layers(sounds: readonly Background[], end: number): Promise<Backing[]> {
    const layers = []
    for (const { file, at, volume, offset = 0, duration = Infinity } of activeSounds(sounds, end)) {
      const track = await audioOf(this.open(file))
      const from = Math.max(0, await track.getFirstTimestamp()) + offset
      const to = Math.min(await track.computeDuration(), from + Math.min(duration, end - at))
      if (!(to > from)) throw new CannotCut('sound', 'The audio file is empty.')
      const clip = placed(limited([{ from, to, volume }]))[0]!
      layers.push({ ...clip, at, track })
    }
    return layers
  }

  /** A silent video has no audio sample description to copy. Let the actual encoder write one. */
  async template() {
    const target = new BufferTarget()
    const output = new Output({ target, format: new Mp4OutputFormat() })
    const source = new AudioSampleSource({ codec: 'aac', bitrate: 192000 })
    output.addAudioTrack(source)
    try {
      await output.start()
      const sample = new AudioSample({ data: new Float32Array(8192), format: 'f32', numberOfChannels: 2, sampleRate: 48000, timestamp: 0 })
      await source.add(sample).finally(() => sample.close())
      await output.finalize()
    } catch (error) {
      await output.cancel().catch(() => {})
      throw error
    }
    const file = new Blob([target.buffer!], { type: 'audio/mp4' })
    return { file, track: (await this.open(file).getPrimaryAudioTrack())! }
  }

  close(): void {
    for (const input of this.inputs.values()) input.dispose()
  }
}

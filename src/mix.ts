// Makes new sound: decodes that of the clips, adds it up as loud as each clip has to be, and encodes the sum.
import {
  AudioSample, AudioSampleSink, AudioSampleSource, MovOutputFormat, NullTarget, Output,
  type AudioCodec, type AudioEncodingConfig, type EncodedPacket, type InputAudioTrack,
} from 'mediabunny'
import { envelopes, limit, peakGain, type AudioFx } from './audiofx.ts'
import type { Backing } from './background.ts'
import { soundLevel, type Placed } from './effects.ts'
import type { Mixer } from './sound.ts'

/** How sound is stored. A frame is one value for each channel. */
interface Form {
  readonly codec: AudioCodec
  readonly numberOfChannels: number
  readonly sampleRate: number
}

const BITS_PER_CHANNEL = 96000
/** Seconds of sound around what is needed, as the first pieces of a decoder and of an encoder lack the ones before them. */
const MARGIN = 0.2
/** Frames that are added up at once. */
const BLOCK = 4096
/** Seconds at which the clock of an encoder begins, as its first piece is for a time before its first sound. */
const BEGIN = 1

/** `tracks` has the sound of each clip, or null for silence. The new sound is stored in the way of `like`. */
export async function mixerOf(clips: readonly Placed[], tracks: readonly (InputAudioTrack | null)[], like: InputAudioTrack, layers: readonly Backing[], fx?: AudioFx): Promise<Mixer<EncodedPacket>> {
  const form: Form = {
    codec: (await like.getCodec())!,
    numberOfChannels: await like.getNumberOfChannels(),
    sampleRate: await like.getSampleRate(),
  }
  const all = [...clips, ...layers]
  const sources = [...tracks, ...layers.map(layer => layer.track)]
  const offsets = layers.map(layer => layer.at - layer.from)
  const { length, delay } = await rhythmOf(form)
  const margin = Math.round(MARGIN * form.sampleRate)
  const left = Math.ceil((margin + delay) / length)
  return {
    length: length / form.sampleRate,
    async *pieces(from, count, shifts) {
      if (count === 0) return
      const first = Math.round(from * form.sampleRate)
      const begin = first + delay - left * length, end = first + count * length + margin
      const gain = fx?.normalize ? await peakGain(mix(clips, tracks, shifts, begin, end, form)) : 1
      const process = fx && envelopes(fx, form.sampleRate, form.numberOfChannels, gain)
      const sound = mix(all, sources, [...shifts, ...offsets], begin, end, form, clips.length, process)
      let number = -left
      for await (const piece of encode(sound, form)) {
        if (number >= 0) yield piece
        if (++number >= count) return
      }
    },
  }
}

/** How many frames the pieces of an encoder have, and how far its first one begins before the first sound. */
async function rhythmOf(form: Form): Promise<{ length: number; delay: number }> {
  const times: number[] = []
  const silence = Array.from({ length: 4 }, () => new Float32Array(BLOCK * form.numberOfChannels))
  for await (const { timestamp } of encode(silence, form)) times.push(Math.round((timestamp - BEGIN) * form.sampleRate))
  return { length: times[1]! - times[0]!, delay: -times[0]! }
}

/** Sound with the rate and the channels of the new track. `begin` is the number of its first frame. */
interface Heard { readonly begin: number; readonly data: Float32Array }

/** Adds up what is heard of all clips from one frame of the new video to another. Those that are not there yet are not opened. */
async function* mix(
  clips: readonly Placed[], tracks: readonly (InputAudioTrack | null)[], shifts: readonly number[], begin: number, end: number, form: Form,
  originals?: number, process?: ReturnType<typeof envelopes>,
): AsyncGenerator<Float32Array> {
  const { sampleRate, numberOfChannels } = form
  const frameAt = (time: number) => Math.round(time * sampleRate)
  const layers = clips.flatMap((clip, i) => {
    const track = tracks[i]
    const [from, to] = [Math.max(begin, frameAt(clip.from + shifts[i]!)), Math.min(end, frameAt(clip.to + shifts[i]!))]
    return track && clip.volume > 0 && to > from ? [{ index: i, layer: new Layer(clip, shifts[i]!, track, from, to, form) }] : []
  })
  try {
    for (let at = begin; at < end; at += BLOCK) {
      const sum = new Float32Array(BLOCK * numberOfChannels)
      const backing = process ? new Float32Array(sum.length) : sum
      for (const { layer, index } of layers) await layer.addTo(process && index >= originals! ? backing : sum, at)
      yield process ? process(sum, backing) : originals === undefined ? sum : sum.map(limit)
    }
  } finally {
    for (const { layer } of layers) await layer.close()
  }
}

/** The sound of one clip between two frames of the new video. It has to be asked for in rising order. */
class Layer {
  private readonly clip: Placed
  private readonly shift: number
  private readonly from: number
  private readonly to: number
  private readonly form: Form
  private readonly pieces: AsyncGenerator<Heard, void>
  /** Undefined before the first piece, null behind the last one. */
  private piece: Heard | null | undefined

  constructor(clip: Placed, shift: number, track: InputAudioTrack, from: number, to: number, form: Form) {
    this.clip = clip
    this.shift = shift
    this.from = from
    this.to = to
    this.form = form
    this.pieces = hear(track, from / form.sampleRate - shift - MARGIN, to / form.sampleRate - shift, shift, form)
  }

  async addTo(sum: Float32Array, at: number): Promise<void> {
    if (at + BLOCK <= this.from || at >= this.to) return
    if (this.piece === undefined) await this.next()
    while (this.piece && this.piece.begin < at + BLOCK) {
      const { begin, data } = this.piece
      const end = begin + data.length / this.form.numberOfChannels
      this.add(sum, at, Math.max(at, begin, this.from), Math.min(at + BLOCK, end, this.to), this.piece)
      if (end > at + BLOCK) return
      await this.next()
    }
  }

  close(): Promise<unknown> {
    return this.pieces.return()
  }

  private async next(): Promise<void> {
    this.piece = (await this.pieces.next()).value ?? null
  }

  private add(sum: Float32Array, at: number, from: number, to: number, { begin, data }: Heard): void {
    const { numberOfChannels, sampleRate } = this.form
    const start = this.shift + this.clip.from
    for (let frame = from; frame < to; frame++) {
      const level = soundLevel(this.clip, frame / sampleRate - start)
      for (let channel = 0; channel < numberOfChannels; channel++) {
        sum[(frame - at) * numberOfChannels + channel]! += level * data[(frame - begin) * numberOfChannels + channel]!
      }
    }
  }
}

/** Decodes a track. Where its sound is heard in the new video is `shift` seconds later than in its own. */
async function* hear(track: InputAudioTrack, from: number, to: number, shift: number, { numberOfChannels, sampleRate }: Form): AsyncGenerator<Heard, void> {
  const heard: Heard[] = []
  // Nothing is encoded here. This is the only way to the converter in Mediabunny.
  const process = (sample: AudioSample) => {
    const data = new Float32Array(sample.numberOfFrames * numberOfChannels)
    sample.copyTo(data, { planeIndex: 0, format: 'f32' })
    heard.push({ begin: Math.round((sample.timestamp + shift) * sampleRate), data })
    return null
  }
  const converter = openEncoder({ codec: 'pcm-f32', transform: { numberOfChannels, sampleRate, process } })
  try {
    await converter.output.start()
    for await (const sample of new AudioSampleSink(track).samples(Math.max(0, from), to)) {
      await converter.source.add(sample).finally(() => sample.close())
      yield* heard.splice(0)
    }
    await converter.output.finalize()
    yield* heard.splice(0)
  } finally {
    await converter.close()
  }
}

async function* encode(blocks: Iterable<Float32Array> | AsyncIterable<Float32Array>, { codec, numberOfChannels, sampleRate }: Form): AsyncGenerator<EncodedPacket, void> {
  const made: EncodedPacket[] = []
  const bitrate = codec.startsWith('pcm') ? {} : { bitrate: BITS_PER_CHANNEL * numberOfChannels }
  const encoder = openEncoder({ codec, ...bitrate, onEncodedPacket: packet => { made.push(packet) } })
  let frames = 0
  try {
    await encoder.output.start()
    for await (const data of blocks) {
      const sample = new AudioSample({ data, format: 'f32', numberOfChannels, sampleRate, timestamp: BEGIN + frames / sampleRate })
      frames += sample.numberOfFrames
      await encoder.source.add(sample).finally(() => sample.close())
      yield* made.splice(0)
    }
    await encoder.output.finalize()
    yield* made.splice(0)
  } finally {
    await encoder.close()
  }
}

function openEncoder(config: AudioEncodingConfig) {
  const output = new Output({ format: new MovOutputFormat({ fastStart: false }), target: new NullTarget() })
  const source = new AudioSampleSource(config)
  output.addAudioTrack(source)
  const close = async () => { if (output.state !== 'finalized') await output.cancel() }
  return { output, source, close }
}

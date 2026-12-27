// Finds out which sound of the videos goes where in the new one, and what of it has to be made anew.
import { canEncodeAudio, EncodedPacketSink, type EncodedPacket, type InputAudioTrack } from 'mediabunny'
import type { AudioFx } from './audiofx.ts'
import type { BackgroundFiles, Backing } from './background.ts'
import type { Placed } from './effects.ts'
import { CannotCut } from './errors.ts'
import { mixerOf } from './mix.ts'
import { bytesOf } from './nal.ts'
import type { Cuttable } from './source.ts'
import { stretchesOf, type Mixer, type Sounds, type Stretch } from './sound.ts'

/** A sound track of the new video. */
export interface SoundTrack {
  /** The first track of its kind, which says how the sound is stored. */
  readonly like: InputAudioTrack
  readonly likeSource: { readonly file: Blob }
  /** For each clip the track with its sound, if it can be copied. */
  readonly copied: readonly (InputAudioTrack | null)[]
  readonly stretches: readonly Stretch[]
  /** Null if everything is copied. */
  readonly mixer: Mixer<EncodedPacket> | null
}

type Clip = Placed & { readonly source: Cuttable }

/** Codecs with which new sound can go into a track with other sound. Of AAC that is only the usual kind. */
const CODECS = /^(mp4a\.40\.2|opus|pcm-.*|ulaw|alaw)$/

/** All that has to be the same for two tracks to become one. */
async function kindOf(track: InputAudioTrack): Promise<string> {
  const config = await track.getDecoderConfig()
  const codec = await track.getCodec()
  if (!config || !codec) return `unknown ${String(await track.getInternalCodecId())}`
  const hex = config.description ? Array.from(bytesOf(config.description, 0), byte => byte.toString(16).padStart(2, '0')).join('') : ''
  // Some encoders of AAC add that there is nothing more to it.
  const description = codec === 'aac' ? hex.replace(/56e500$/, '') : hex
  return [codec, config.codec, config.sampleRate, config.numberOfChannels, description].join()
}

async function takesNewSound(track: InputAudioTrack): Promise<boolean> {
  const config = await track.getDecoderConfig()
  const codec = await track.getCodec()
  return !!config && !!codec && CODECS.test(codec.startsWith('pcm') ? codec : config.codec)
}

async function canMake(track: InputAudioTrack): Promise<boolean> {
  if (!(await takesNewSound(track))) return false
  const { numberOfChannels, sampleRate } = (await track.getDecoderConfig())!
  return canEncodeAudio((await track.getCodec())!, { numberOfChannels, sampleRate })
}

/** The codec of a sound track into which no browser can put new sound, or null if there is none. */
export async function fixedSoundOf(sources: readonly Cuttable[]): Promise<string | null> {
  const count = Math.max(0, ...sources.map(({ audio }) => audio.length))
  for (let i = 0; i < count; i++) {
    const tracks = sources.flatMap(({ audio }) => audio[i] ?? [])
    const answers = await Promise.all(tracks.map(takesNewSound))
    if (!answers.includes(true)) return (await tracks[0]!.getCodec()) ?? 'unknown'
  }
  return null
}

export async function soundTracksOf(clips: readonly Clip[], layers: readonly Backing[], audio: BackgroundFiles, fx?: AudioFx): Promise<SoundTrack[]> {
  const count = Math.max(...clips.map(({ source }) => source.audio.length))
  if (!count && layers.length) {
    const source = await audio.template()
    const copied = clips.map(() => null)
    const mixer = await mixerOf(clips, copied, source.track, layers)
    return [{ like: source.track, likeSource: source, copied, stretches: stretchesOf(clips, () => false), mixer }]
  }
  return Promise.all(Array.from({ length: count }, (_, i) => soundTrackOf(clips, i, i === 0 ? layers : [], i === 0 ? fx : undefined)))
}

async function soundTrackOf(clips: readonly Clip[], number: number, layers: readonly Backing[], fx?: AudioFx): Promise<SoundTrack> {
  const own = clips.map(({ source }) => source.audio[number] ?? null)
  const kinds = await Promise.all(own.map(track => track && kindOf(track)))
  const seconds = (kind: string | null) => clips.reduce((sum, { from, to }, i) => sum + (kinds[i] === kind ? to - from : 0), 0)
  const byUse = [...new Set(kinds)].filter(kind => kind !== null).sort((a, b) => seconds(b) - seconds(a))
  for (const kind of byUse) {
    const first = kinds.indexOf(kind)
    const like = own[first]!
    const copied = own.map((track, i) => (kinds[i] === kind ? track : null))
    const stretches = stretchesOf(clips, clip => !fx && !layers.length && copied[clip] !== null)
    const isCopied = stretches.every(({ clip }) => clip !== null)
    if (!isCopied && !(await canMake(like))) continue
    if (!isCopied) await checkDecoding(own)
    return { like, likeSource: clips[first]!.source, copied, stretches, mixer: isCopied ? null : await mixerOf(clips, own, like, layers, fx) }
  }
  const codec = await own.find(track => track)!.getCodec()
  throw new CannotCut('sound', 'This browser cannot make new sound like that of these videos.', codec)
}

async function checkDecoding(tracks: readonly (InputAudioTrack | null)[]): Promise<void> {
  for (const track of new Set(tracks)) {
    if (track && !(await track.canDecode())) throw new CannotCut('sound', 'This browser cannot decode the sound of one of the videos.', await track.getCodec())
  }
}

/** The pieces of a track as they are stored. */
export function packetsOf(track: InputAudioTrack): Sounds<EncodedPacket> {
  const sink = new EncodedPacketSink(track)
  return {
    at: async time => (await sink.getPacket(time)) ?? sink.getFirstPacket(),
    after: sound => sink.getNextPacket(sound),
  }
}

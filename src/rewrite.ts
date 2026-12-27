// Writes MKV files, and MP4 files in fragments, packet by packet.
import {
  BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, MATROSKA, MkvOutputFormat,
  MovOutputFormat, Mp4OutputFormat, Output, QTFF, StreamTarget, TextSubtitleSource, WEBM, type AudioCodec, type Input, type OutputFormat,
} from 'mediabunny'
import { CannotCut } from './errors.ts'
import { eachPicture, type Planned } from './pictures.ts'
import { writeTo } from './scratch.ts'
import { soundsOf, type Part } from './sound.ts'
import type { LaidClip } from './layout.ts'
import type { Cuttable } from './source.ts'
import { linedUp, toVtt, withPlainTexts } from './subtitles.ts'
import { packetsOf, type SoundTrack } from './tracks.ts'

export interface Work {
  /** The video that the new one is modelled on. */
  readonly target: Cuttable
  readonly parts: readonly Planned[]
  readonly clips: readonly LaidClip[]
  readonly sounds: readonly SoundTrack[]
  /** What to keep outside the pictures, if it is not what the target has. */
  readonly record: Uint8Array | null
  /** Called when a picture is done. */
  readonly onPicture: (isMade: boolean, isWork: boolean) => void
}

/** New subtitles are only written into MKV files. */
export async function rewrite({ target: like, parts, clips, sounds, record, onPicture }: Work, scratch?: FileSystemFileHandle): Promise<Blob> {
  const { codec, config, video, input } = like
  const target = scratch ? new StreamTarget(await writeTo(scratch), { chunked: true }) : new BufferTarget()
  const format = await formatLike(input)
  const output = new Output({ format, target })
  const pictures = new EncodedVideoPacketSource(codec.name)
  output.addVideoTrack(pictures, { rotation: await video.getRotation(), flip: await video.getFlip() })
  const writers = await addSounds(output, sounds, clips)
  const texts = format instanceof MkvOutputFormat ? linedUp(clips) : []
  const subtitles = texts.length ? new TextSubtitleSource('webvtt') : null
  if (subtitles) output.addSubtitleTrack(subtitles)
  output.setMetadataTags(await input.getMetadataTags())
  const decoderConfig = record ? { ...config, description: record } : config
  try {
    await output.start()
    // They are small enough to wait in memory for the pictures.
    void subtitles?.add(toVtt(texts))
    subtitles?.close()
    await eachPicture(parts, null, async ({ part, data, isKey, isMade, timestamp, duration }) => {
      const { from, at } = parts[part]!
      const time = Math.max(0, timestamp - from + at)
      await pictures.add(new EncodedPacket(data!, isKey ? 'key' : 'delta', time, duration), { decoderConfig })
      for (const writer of writers) await writer.writeUntil(time)
      onPicture(isMade, true)
    })
    for (const writer of writers) await writer.writeUntil(Infinity)
    await output.finalize()
  } catch (error) {
    if (output.state !== 'finalized') await output.cancel().catch(() => {})
    throw error
  }
  const file = target instanceof BufferTarget ? new Blob([target.buffer!], { type: await output.getMimeType() }) : await scratch!.getFile()
  return subtitles ? withPlainTexts(file) : file
}

export async function isMatroska(input: Input): Promise<boolean> {
  const format = await input.getFormat()
  return format === MATROSKA || format === WEBM
}

async function formatLike(input: Input): Promise<OutputFormat> {
  if (await isMatroska(input)) return new MkvOutputFormat()
  return (await input.getFormat()) === QTFF ? new MovOutputFormat({ fastStart: false }) : new Mp4OutputFormat({ fastStart: false })
}

/** All sound tracks come along. One that does not fit into the new file is an error rather than lost. */
async function addSounds(output: Output, tracks: readonly SoundTrack[], clips: readonly Part[]): Promise<SoundWriter[]> {
  const writers: SoundWriter[] = []
  for (const track of tracks) {
    const { like } = track
    const codec = await like.getCodec()
    if (!codec || !output.format.getSupportedAudioCodecs().includes(codec)) {
      throw new CannotCut('sound', `The sound of this video (${codec ?? 'of an unknown kind'}) cannot be written to this kind of file.`, codec)
    }
    const to = new EncodedAudioPacketSource(codec as AudioCodec)
    output.addAudioTrack(to, {
      languageCode: await like.getLanguageCode(),
      name: (await like.getName()) ?? undefined,
      disposition: await like.getDisposition(),
    })
    writers.push(new SoundWriter(track, to, clips))
  }
  return writers
}

interface Piece { readonly sound: EncodedPacket; readonly time: number; readonly duration: number }

/**
 * Copies the sound of a track in step with the pictures. What is written ahead of the other tracks waits
 * in memory, and each piece of sound would keep a large block of the source there.
 */
class SoundWriter {
  private readonly from: SoundTrack
  private readonly to: EncodedAudioPacketSource
  private readonly pieces: AsyncGenerator<Piece>
  private next: Piece | null | undefined

  constructor(from: SoundTrack, to: EncodedAudioPacketSource, clips: readonly Part[]) {
    this.from = from
    this.to = to
    this.pieces = soundsOf(clips, from.stretches, clip => packetsOf(from.copied[clip]!), from.mixer)
  }

  async writeUntil(end: number): Promise<void> {
    if (this.next === undefined) this.next = (await this.pieces.next()).value ?? null
    while (this.next && this.next.time <= end) {
      const { sound, time, duration } = this.next
      const decoderConfig = (await this.from.like.getDecoderConfig()) ?? undefined
      await this.to.add(new EncodedPacket(sound.data, sound.type, time, duration, undefined, undefined, sound.sideData), { decoderConfig })
      this.next = (await this.pieces.next()).value ?? null
    }
  }
}

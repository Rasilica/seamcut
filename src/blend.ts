// Draws the pictures of a clip while it comes in or goes out, or while something is written over it.
import type { EncodedPacket } from 'mediabunny'
import { seenAt } from './captions.ts'
import { drawnAs, type Drawable, type Easel, type Painter } from './color.ts'
import { pictureLevel } from './effects.ts'
import type { LaidClip } from './layout.ts'
import { planConversion, TOLERANCE } from './plan.ts'
import type { Frame } from './source.ts'

const LONGEST_QUEUE = 8

type Seen = { readonly clip: LaidClip; readonly frame: Drawable }

/** `shown` are the pictures to paint, which are those of `clip`. While it comes in, `under` is there as well. */
export function blenderOf(shown: readonly EncodedPacket[], { clip, frame: from }: Seen, under: Seen | null, easel: Easel): Painter {
  const byTime = new Map(shown.map(picture => [picture.microsecondTimestamp, picture]))
  let viewer: Viewer | null = null
  return {
    decoder: drawnAs(from, easel.to),
    async paint(frame, time = frame.timestamp) {
      const { timestamp, duration } = byTime.get(time)!
      const begin = timestamp - clip.from
      const level = under ? pictureLevel(clip, begin) : pictureLevel(clip, begin, begin + duration)
      easel.clear()
      if (under) {
        viewer ??= new Viewer(under, easel.to)
        const time = begin + clip.at - under.clip.at + under.clip.from
        await easel.lay(await viewer.at(time), under.frame)
        easel.write(seenAt(under.clip.captions, time))
      }
      await easel.lay(frame, from, level)
      easel.write(seenAt(clip.captions, timestamp), level)
      return easel.finish(time)
    },
    close: () => viewer?.close(),
  }
}

/** Shows the last pictures of a clip at times that rise. */
class Viewer {
  private readonly clip: LaidClip
  private readonly decoder: VideoDecoder
  private pictures: AsyncGenerator<EncodedPacket> | null = null
  /** The one that is shown and those that come after it. They belong to this. */
  private frames: VideoFrame[] = []
  private isDone = false
  private failure: unknown

  constructor({ clip, frame }: Seen, to: Frame) {
    this.clip = clip
    this.decoder = new VideoDecoder({
      output: one => { this.frames.push(one) },
      error: error => { this.failure ??= error },
    })
    this.decoder.configure({ ...clip.source.config, ...drawnAs(frame, to) })
  }

  async at(time: number): Promise<VideoFrame> {
    const limit = (time + TOLERANCE) * 1e6
    for (;;) {
      while (this.frames[1] && this.frames[1].timestamp <= limit) this.frames.shift()!.close()
      if (this.failure) throw this.failure
      if (this.frames[1] || this.isDone) break
      await this.decodeMore(time)
    }
    if (!this.frames[0]) throw new Error('The browser did not decode a picture.')
    return this.frames[0]
  }

  close(): void {
    if (this.decoder.state !== 'closed') this.decoder.close()
    for (const frame of this.frames.splice(0)) frame.close()
  }

  private async decodeMore(time: number): Promise<void> {
    const { track, to } = this.clip
    if (this.decoder.decodeQueueSize >= LONGEST_QUEUE) return new Promise(resolve => setTimeout(resolve, 1))
    if (!this.pictures) {
      const [step] = await planConversion(track, time, to)
      this.pictures = track.read(step!.first, step!.last)
    }
    const { value, done } = await this.pictures.next()
    if (!done) return this.decoder.decode(value.toEncodedVideoChunk())
    await this.decoder.flush()
    this.isDone = true
  }
}

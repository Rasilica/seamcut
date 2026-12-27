import { EncodedPacketSink, type EncodedPacket, type InputVideoTrack } from 'mediabunny'
import type { Codec } from './codec.ts'
import { split } from './nal.ts'
import { isBefore, TOLERANCE, type Pictures } from './plan.ts'

/** The pictures of a track. They are looked up one by one, as a long video has very many. */
export class Track implements Pictures<EncodedPacket> {
  private readonly sink: EncodedPacketSink
  private readonly codec: Codec
  private readonly lengthSize: number
  private readonly starts = new Map<number, boolean>()

  constructor(track: InputVideoTrack, codec: Codec, record: AllowSharedBufferSource) {
    this.sink = new EncodedPacketSink(track)
    this.codec = codec
    this.lengthSize = codec.lengthSizeOf(record)
  }

  /** The file may call a picture a key picture although later ones refer to pictures before it. */
  async isStart(picture: EncodedPacket): Promise<boolean> {
    if (picture.type !== 'key') return false
    const known = this.starts.get(picture.sequenceNumber)
    if (known !== undefined) return known
    const found = this.codec.isStart(split((await this.load(picture)).data, this.lengthSize))
    this.starts.set(picture.sequenceNumber, found)
    return found
  }

  async startBefore(time: number): Promise<EncodedPacket | null> {
    let picture = await this.sink.getKeyPacket(time + TOLERANCE, { metadataOnly: true })
    while (picture && !(await this.isStart(picture))) {
      picture = await this.sink.getKeyPacket(picture.timestamp - TOLERANCE, { metadataOnly: true })
    }
    return picture
  }

  /** When the start nearest to `time` is shown. */
  async startNear(time: number): Promise<number> {
    const before = await this.startBefore(time)
    let after = before && (await this.sink.getNextKeyPacket(before, { metadataOnly: true }))
    while (after && !(await this.isStart(after))) after = await this.sink.getNextKeyPacket(after, { metadataOnly: true })
    const times = [before, after].flatMap(picture => (picture ? [picture.timestamp] : []))
    return times.length ? times.reduce((a, b) => (Math.abs(b - time) < Math.abs(a - time) ? b : a)) : 0
  }

  /** When the start before or after `time` is shown, or `time` if there is none. */
  async startBeside(time: number, by: -1 | 1): Promise<number> {
    if (by < 0) return (await this.startBefore(time - 2 * TOLERANCE))?.timestamp ?? time
    let next = await this.sink.getKeyPacket(time + TOLERANCE, { metadataOnly: true })
    do next = next && (await this.sink.getNextKeyPacket(next, { metadataOnly: true }))
    while (next && !(await this.isStart(next)))
    return next?.timestamp ?? time
  }

  from(picture: EncodedPacket): AsyncIterable<EncodedPacket> {
    return this.sink.packets(picture, undefined, { metadataOnly: true })
  }

  /** The pictures from `first` to `last` with their data, without those that need pictures before `first`. */
  async *read(first: EncodedPacket, last: EncodedPacket): AsyncGenerator<EncodedPacket> {
    for await (const picture of this.sink.packets(await this.load(first))) {
      if (!isBefore(first, picture)) yield picture
      if (picture.sequenceNumber >= last.sequenceNumber) return
    }
  }

  /** Bits per second from `first` to `last`. Less than a second counts as one, as it is mostly a complete picture. */
  async bitrate(first: EncodedPacket, last: EncodedPacket): Promise<number> {
    let bytes = 0
    let seconds = 0
    for await (const picture of this.from(first)) {
      bytes += picture.byteLength
      seconds += picture.duration
      if (picture.sequenceNumber >= last.sequenceNumber) break
    }
    return (bytes * 8) / Math.max(1, seconds)
  }

  /** When the picture that is seen at `time` begins. */
  async startOf(time: number): Promise<number> {
    const picture = (await this.sink.getPacket(time + TOLERANCE, { metadataOnly: true })) ?? (await this.sink.getFirstPacket({ metadataOnly: true }))
    return picture?.timestamp ?? time
  }

  /** The time when the first picture at or after `time` is shown, or the end of the video. */
  async snap(time: number): Promise<number> {
    const before = await this.sink.getPacket(time + TOLERANCE, { metadataOnly: true })
    if (!before) return (await this.sink.getFirstPacket({ metadataOnly: true }))?.timestamp ?? 0
    if (before.timestamp >= time - TOLERANCE) return before.timestamp
    const end = before.timestamp + before.duration
    const next = await this.sink.getPacket(end + TOLERANCE, { metadataOnly: true })
    return next && next.timestamp > before.timestamp ? next.timestamp : end
  }

  /** The picture with its data. */
  async load(picture: EncodedPacket): Promise<EncodedPacket> {
    const loaded = await this.sink.getPacket(picture.timestamp)
    if (loaded?.sequenceNumber !== picture.sequenceNumber) throw new Error('Two pictures of the video have the same time.')
    return loaded
  }
}

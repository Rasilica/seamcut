// Goes through the pictures of the new video and makes or changes those that cannot stay as they are.
import type { EncodedPacket } from 'mediabunny'
import type { Origin } from './codec.ts'
import type { Painter } from './color.ts'
import type { Reencoder } from './encode.ts'
import type { Step } from './plan.ts'
import type { Part } from './sound.ts'
import type { Cuttable } from './source.ts'
import type { Track } from './video.ts'

/** A part of the new video with everything that is needed to write its pictures. */
export interface Planned extends Part {
  readonly source: Cuttable
  readonly track: Track
  readonly steps: readonly Step<EncodedPacket>[]
  /** What is done to pictures that are copied. */
  readonly origin: Origin
  /** Whether that leaves them as they are. */
  readonly isPlain: boolean
  readonly reencoder: Reencoder | null
  /** Only for pictures that are drawn: of another shape than the new video, or while something is done to them. */
  readonly painter?: Painter | undefined
}

export interface Picture {
  readonly part: number
  /** Its number in the source. */
  readonly index: number
  /** When it is shown in the source, and for how long. */
  readonly timestamp: number
  readonly duration: number
  /** Null for one that stays as it is in the source, if those are not read. */
  readonly data: Uint8Array | null
  readonly isKey: boolean
  readonly isMade: boolean
}

/** The pictures of a part from one to another by number, for sources that need not be read to copy them. */
export type Skim = (part: number, first: EncodedPacket, last: EncodedPacket) => Iterable<Pick<Picture, 'index' | 'timestamp' | 'duration' | 'isKey'>>

export async function eachPicture(parts: readonly Planned[], skim: Skim | null, use: (picture: Picture) => Promise<void>): Promise<void> {
  // Several encoders took part, so each has to say when it is its turn.
  const isMixed = parts.some(({ reencoder, isPlain }) => reencoder || !isPlain)
  let isFirst = true
  for (const [part, planned] of parts.entries()) for (const step of planned.steps) {
    if (step.kind === 'encode') await remake(part, planned, step, use)
    else await copy(part, planned, step, isMixed, isFirst, skim, use)
    isFirst = false
  }
}

async function copy(
  part: number, { source: { codec }, track, origin, isPlain }: Planned, { first, last }: Step<EncodedPacket>,
  isMixed: boolean, isFirst: boolean, skim: Skim | null, use: (picture: Picture) => Promise<void>,
): Promise<void> {
  const { data: stored } = await track.load(first)
  const converted = origin.convert(stored)
  const restarted = isFirst ? converted : codec.restart(converted, origin.own)
  const begin = isMixed ? origin.announce(restarted) : restarted
  if (skim && isPlain) {
    for (const picture of skim(part, first, last)) {
      const data = picture.index === first.sequenceNumber && begin !== stored ? begin : null
      await use({ part, ...picture, data, isMade: false })
    }
    return
  }
  for await (const { sequenceNumber: index, timestamp, duration, type, data } of track.read(first, last)) {
    const written = index === first.sequenceNumber ? begin : origin.convert(data)
    await use({ part, index, timestamp, duration, data: written, isKey: type === 'key', isMade: false })
  }
}

/** Encodes the pictures of a step again. */
async function remake(
  part: number, { source: { config }, track, reencoder, painter }: Planned, step: Extract<Step<EncodedPacket>, { kind: 'encode' }>,
  use: (picture: Picture) => Promise<void>,
): Promise<void> {
  const { sets } = reencoder!
  const byTime = new Map(step.shown.map(picture => [picture.microsecondTimestamp, picture]))
  const wanted = new Map<number, number[]>()
  let first = step.shown[0]!
  for (const picture of step.shown) {
    // One that is there several times in a row is decoded once.
    if (picture.sequenceNumber !== first.sequenceNumber) first = picture
    const key = first.microsecondTimestamp
    wanted.set(key, [...(wanted.get(key) ?? []), picture.microsecondTimestamp])
  }
  let isFirst = true
  await reencoder!.run({
    config,
    painter,
    wanted,
    chunks: chunksOf(track, step),
    onPicture: async (coded, time, isKey) => {
      const { sequenceNumber: index, timestamp, duration } = byTime.get(time)!
      const converted = sets.convert(coded)
      const data = isFirst ? sets.announce(converted) : converted
      isFirst = false
      await use({ part, index, timestamp, duration, data, isKey, isMade: true })
    },
  })
}

async function* chunksOf(track: Track, { first, last }: Step<EncodedPacket>): AsyncGenerator<EncodedVideoChunk> {
  for await (const picture of track.read(first, last)) yield picture.toEncodedVideoChunk()
}

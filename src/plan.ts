/** One coded picture. Times are in seconds, `sequenceNumber` is the place in the file. */
export interface Picture {
  readonly timestamp: number
  readonly duration: number
  readonly sequenceNumber: number
}

/** Finds pictures in a video. */
export interface Pictures<P extends Picture> {
  /** The last picture shown at or before `time` where decoding can start afresh. */
  startBefore(time: number): Promise<P | null>
  /** The pictures behind `picture` in the order they are stored, starting with itself. */
  from(picture: P): AsyncIterable<P>
  isStart(picture: P): Promise<boolean>
}

/** Both leave out the pictures that are stored behind `first` but shown before it, as these need even earlier ones. */
export type Step<P extends Picture> =
  /** Take the coded pictures from `first` to `last` as they are. */
  | { kind: 'copy'; first: P; last: P }
  /** Decode from `first` to `last` and encode the ones in `shown`, which are in the order they are shown. */
  | { kind: 'encode'; first: P; last: P; shown: P[] }

/** Times that differ by less belong to the same picture. */
export const TOLERANCE = 0.0005

/** Neither H.264 nor HEVC stores a picture more than 16 pictures late. */
const LONGEST_DELAY = 16

const byTime = (a: Picture, b: Picture): number => a.timestamp - b.timestamp

/** Whether `picture`, which is stored behind the start `first`, is shown before it. HEVC has such pictures. */
export const isBefore = (first: Picture, picture: Picture): boolean => picture.timestamp < first.timestamp - TOLERANCE

/**
 * The pictures from `first` up to the next start, or until all that are shown before `to` are found.
 * `next` is the start that was reached. It is part of the group together with the pictures behind it
 * that are shown before it, as these need both.
 */
async function collect<P extends Picture>(pictures: Pictures<P>, first: P, to: number): Promise<{ group: P[]; next: P | null }> {
  const group: P[] = []
  let next: P | null = null
  let later = 0
  for await (const picture of pictures.from(first)) {
    if (next && !isBefore(next, picture)) break
    if (!next && group.length > 0 && (await pictures.isStart(picture))) next = picture
    group.push(picture)
    later = picture.timestamp >= to - TOLERANCE ? later + 1 : 0
    if (!next && later > LONGEST_DELAY) break
  }
  return { group, next }
}

/** How many pictures from the beginning of `group` are shown before `to` and before all the others. */
export function countCopied(group: readonly Picture[], to: number): number {
  const earliestAfter: number[] = new Array(group.length + 1).fill(Infinity)
  for (let i = group.length - 1; i >= 0; i--) earliestAfter[i] = Math.min(earliestAfter[i + 1]!, group[i]!.timestamp)
  let copied = 0
  let latest = -Infinity
  for (const [i, picture] of group.entries()) {
    if (picture.timestamp >= to - TOLERANCE) break
    latest = Math.max(latest, picture.timestamp)
    if (latest < earliestAfter[i + 1]!) copied = i + 1
  }
  return copied
}

function encodeStep<P extends Picture>(group: readonly P[], wanted: readonly P[]): Step<P>[] {
  if (wanted.length === 0) return []
  const last = wanted.reduce((a, b) => (b.sequenceNumber > a.sequenceNumber ? b : a))
  return [{ kind: 'encode', first: group[0]!, last, shown: wanted.toSorted(byTime) }]
}

/**
 * What to do to get the pictures shown from `from` until `to`. Only groups of pictures that a cut goes
 * through are encoded again, and of the last group only the few that cannot do without a later picture.
 */
export async function plan<P extends Picture>(pictures: Pictures<P>, from: number, to: number): Promise<Step<P>[]> {
  const before = await pictures.startBefore(from)
  if (!before) throw new Error('The video has no complete picture to start from.')
  let first: P | null = before
  let head: Step<P>[] = []
  if (before.timestamp < from - TOLERANCE) {
    const { group, next } = await collect(pictures, before, to)
    const end = Math.min(to, next?.timestamp ?? Infinity)
    head = encodeStep(group, group.filter(p => p.timestamp >= from - TOLERANCE && p.timestamp < end - TOLERANCE))
    first = next
  }
  if (!first || first.timestamp >= to - TOLERANCE) return head

  // The start of the group that the end goes through.
  const last = (await pictures.startBefore(to - 2 * TOLERANCE)) ?? first
  const { group: all } = await collect(pictures, last, to)
  const group = first.sequenceNumber === last.sequenceNumber ? all.filter(p => !isBefore(first, p)) : all
  const copied = countCopied(group, to)
  const rest = group.slice(copied).filter(p => p.timestamp < to - TOLERANCE)
  return [...head, ...copyStep(first, last, group, copied), ...encodeStep(group, rest)]
}

/** What to do to encode everything that is shown from `from` until `to` again. */
export async function planConversion<P extends Picture>(pictures: Pictures<P>, from: number, to: number): Promise<Step<P>[]> {
  const first = await pictures.startBefore(from)
  if (!first) throw new Error('The video has no complete picture to start from.')
  const shown: P[] = []
  let later = 0
  for await (const picture of pictures.from(first)) {
    later = picture.timestamp >= to - TOLERANCE ? later + 1 : 0
    if (later > LONGEST_DELAY) break
    if (!later && picture.timestamp >= from - TOLERANCE) shown.push(picture)
  }
  return encodeStep([first], shown)
}

function copyStep<P extends Picture>(first: P, last: P, group: readonly P[], copied: number): Step<P>[] {
  if (copied > 0) return [{ kind: 'copy', first, last: group[copied - 1]! }]
  if (first.sequenceNumber === last.sequenceNumber) return []
  throw new Error('The pictures of the video are stored in an order that cannot be cut.')
}

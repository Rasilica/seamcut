// Says where the clips go in the new video, and what has to be done for the pictures of each.
import type { EncodedPacket } from 'mediabunny'
import { limited, placed, type Effects, type Placed } from './effects.ts'
import { plan, planConversion, TOLERANCE, type Step } from './plan.ts'
import type { Part } from './sound.ts'
import { fitOf, type Cuttable, type Fit } from './source.ts'
import { Track } from './video.ts'

export interface OpenedClip extends Effects {
  readonly source: Cuttable
  readonly from: number
  readonly to: number
}

/** A clip in the new video, which begins and ends with a picture. */
export interface LaidClip extends Placed, Pick<Required<Effects>, 'fadeOut' | 'captions' | 'subtitles'> {
  readonly source: Cuttable
  readonly track: Track
  readonly fit: Fit
}

/** Some of the pictures, with what to do for them but not yet with what does it. */
export interface Stage extends Part {
  readonly source: Cuttable
  readonly track: Track
  readonly fit: Fit
  readonly steps: readonly Step<EncodedPacket>[]
  /** If these are drawn: the clip that they are from, and the one before if it is still seen. */
  readonly drawn: {
    readonly clip: LaidClip
    readonly under: LaidClip | null
    /** When captions begin and end, if these are drawn for nothing else. */
    readonly edges: readonly number[] | null
  } | null
  /** Whether so much is encoded together with these that the best quality would make the file far larger. */
  readonly isLong: boolean
}

/** The longest time in seconds that a picture stays the same during an effect. */
const LONGEST_STILL = 0.05
/** Seconds of captions that get the best quality. */
const LONGEST_BEST = 60

export const trackOf = ({ video, codec, config }: Cuttable): Track => new Track(video, codec, config.description!)

export async function layOut(opened: readonly OpenedClip[], target: Cuttable, isCopied: boolean): Promise<{ clips: LaidClip[]; stages: Stage[] }> {
  const tracks = new Map<Cuttable, Track>()
  const found = []
  for (const clip of opened) {
    const { source } = clip
    const track = tracks.get(source) ?? trackOf(source)
    tracks.set(source, track)
    const [from, to] = [await track.snap(clip.from), await track.snap(clip.to)]
    if (to > from) found.push({ ...clip, track, from, to, fit: await fitOf(source, target) })
  }
  const kept = isCopied ? await withoutEncoding(placed(limited(found))) : found
  const clips = placed(await atPictures(limited(kept)))
  const ranges = []
  for (const [i, clip] of clips.entries()) ranges.push(...(await rangesOf(clip, clips[i - 1])))
  const written = ranges.reduce((sum, { from, to, drawn }) => sum + (drawn?.edges ? to - from : 0), 0)
  const stages: Stage[] = []
  for (const range of chainsOf(ranges).map(whole)) {
    const { fit, drawn } = range
    const isLong = drawn ? !!drawn.edges && (fit === 'converted' || written > LONGEST_BEST) : fit === 'converted'
    stages.push({ ...range, isLong, steps: await stepsFor(range) })
  }
  return { clips, stages }
}

type Range = Omit<Stage, 'steps' | 'isLong'>

/** What is left of the clips when only pictures are used that can be copied. */
async function withoutEncoding<C extends Omit<Range, 'drawn'>>(clips: readonly C[]): Promise<C[]> {
  const kept: C[] = []
  for (const chain of chainsOf(clips)) {
    const { track, fit, from, to } = whole(chain)
    const steps = fit === 'converted' ? [] : await plan(track, from, to)
    const i = steps.findIndex(({ kind }) => kind === 'copy')
    const next = steps[i + 1]
    const [begin, end] = [steps[i]?.first.timestamp ?? Infinity, next?.kind === 'encode' ? next.shown[0]!.timestamp : to]
    const left = chain.map(clip => ({ ...clip, from: Math.max(begin, clip.from), to: Math.min(end, clip.to) }))
    kept.push(...(fit === 'converted' ? chain : left.filter(clip => clip.to > clip.from + TOLERANCE)))
  }
  return kept
}

/** Lets the pictures of the clips that go out begin to do so with a picture. */
async function atPictures<C extends OpenedClip & Required<Effects> & { track: Track }>(clips: readonly C[]): Promise<C[]> {
  const snap = async (length: number, { track, to }: C) => (length > 0 ? to - (await track.snap(to - length)) : 0)
  return Promise.all(clips.map(async (clip, i) => ({
    ...clip, blend: i > 0 ? await snap(clip.blend, clips[i - 1]!) : 0, fadeOut: await snap(clip.fadeOut, clip),
  })))
}

/** The pictures of a clip while it comes in, while nothing is done to them, and while it goes out. */
async function rangesOf(clip: LaidClip, before: LaidClip | undefined): Promise<Range[]> {
  const { source, track, fit, from, to, at, blend, pictureIn, pictureOut } = clip
  const isBlending = blend > 0
  // What is seen while the next clip comes in belongs to that.
  const begin = pictureIn > 0 ? await track.snap(from + pictureIn) : from
  const end = to - pictureOut
  const range = (first: number, last: number, drawn: Stage['drawn']): Range[] =>
    last > first + TOLERANCE ? [{ source, track, fit, from: first, to: last, at: at + first - from, drawn }] : []
  const written = await writtenIn(clip, begin, end)
  const animated = clip.captions.some(({ animation }) => animation && animation !== 'none')
  const edges = animated ? null : clip.captions.flatMap(caption => [caption.from, caption.to]).sort((a, b) => a - b)
  return [
    ...range(from, begin, { clip, under: isBlending ? before! : null, edges: null }),
    ...written.flatMap((span, i) => [...range(written[i - 1]?.to ?? begin, span.from, null), ...range(span.from, span.to, { clip, under: null, edges })]),
    ...range(written.at(-1)?.to ?? begin, end, null),
    ...(clip.fadeOut > 0 ? range(end, to, { clip, under: null, edges: null }) : []),
  ]
}

interface Span { readonly from: number; readonly to: number }

/** From which picture to which other one there are captions. Where nothing between two of them can be copied, both are one. */
async function writtenIn({ track, fit, captions }: LaidClip, begin: number, end: number): Promise<Span[]> {
  const canCopy = async (from: number, to: number) => fit !== 'converted' && (await plan(track, from, to)).some(({ kind }) => kind === 'copy')
  let spans: Span[] = []
  for (const { from, to } of captions.filter(one => one.from < end - TOLERANCE && one.to > begin + TOLERANCE).sort((a, b) => a.from - b.from)) {
    const span = { from: Math.max(begin, await track.startOf(from)), to: Math.min(end, await track.snap(to)) }
    const last = spans.at(-1)
    const isOne = last && (span.from <= last.to + TOLERANCE || !(await canCopy(last.to, span.from)))
    spans = isOne ? [...spans.slice(0, -1), { from: last.from, to: Math.max(last.to, span.to) }] : [...spans, span]
  }
  return spans
}

async function stepsFor({ track, fit, from, to, drawn }: Range): Promise<Step<EncodedPacket>[]> {
  if (!drawn && fit !== 'converted') return plan(track, from, to)
  const steps = await planConversion(track, from, to)
  return drawn ? steps.map(step => (step.kind === 'encode' ? { ...step, shown: repeated(step.shown, to, drawn.edges) } : step)) : steps
}

/**
 * Repeats pictures that are shown for long, as in recordings of a screen: all the time, so that an effect
 * does not jump, or only at `edges`, so that a caption comes and goes when it has to.
 */
const repeated = (shown: readonly EncodedPacket[], end: number, edges: readonly number[] | null): EncodedPacket[] => shown.flatMap((picture, i) => {
  const { timestamp: begin } = picture
  const until = shown[i + 1]?.timestamp ?? end
  const count = Math.max(1, Math.ceil((until - begin) / LONGEST_STILL - 0.01))
  const times = Array.from({ length: count }, (_, n) => begin + (n * (until - begin)) / count)
  const found = !edges || count === 1 ? times : edges.reduce((all, edge) => (edge > all.at(-1)! + TOLERANCE && edge < until - TOLERANCE ? [...all, edge] : all), [begin])
  return found.map((timestamp, n) => picture.clone({ timestamp, duration: (found[n + 1] ?? until) - timestamp }))
})

/** Groups of parts of which each goes on with what the one before ends with. */
export function chainsOf<P extends Part & { readonly source: Cuttable; readonly drawn?: unknown }>(parts: readonly P[]): P[][] {
  return parts.reduce<P[][]>((chains, part) => {
    const last = chains.at(-1)?.at(-1)
    const goesOn = last?.source === part.source && Math.abs(last.to - part.from) < TOLERANCE && Math.abs(last.at + last.to - last.from - part.at) < TOLERANCE
    return goesOn && !last.drawn && !part.drawn ? [...chains.slice(0, -1), [...chains.at(-1)!, part]] : [...chains, [part]]
  }, [])
}

export const whole = <P extends Part>(chain: readonly P[]): P => ({ ...chain[0]!, to: chain.at(-1)!.to })

/** Where the texts of the clips are shown. Those of one that comes in wait until the clip before it is gone. */
export const textsOf = (clips: readonly LaidClip[]): (Part & { readonly source: Cuttable })[] =>
  chainsOf(clips.map(({ source, from, to, at, blend }) => ({ source, from: from + blend, to, at: at + blend }))).map(whole)

// How the clips of a new video come in and go out, how loud they are, and what is written over them.
import { checkStyle, type Caption, type Subtitle } from './captions.ts'
import type { Part } from './sound.ts'

/** What is done to a clip besides cutting it. Lengths are in seconds, and none becomes longer than half of its clip. */
export interface Effects {
  /** How loud it is: 1 is as loud as in the source, 0 is silent. */
  readonly volume?: number | undefined
  /** How long it comes in over the end of the clip before it. The new video becomes shorter by as much. */
  readonly blend?: number | undefined
  /** How long it takes to come out of black and silence, and to go back there. */
  readonly fadeIn?: number | undefined
  readonly fadeOut?: number | undefined
  /** The same for the sound alone. */
  readonly soundIn?: number | undefined
  readonly soundOut?: number | undefined
  /** Words that are drawn into the pictures. Only the pictures behind them are made anew. */
  readonly captions?: readonly Caption[] | undefined
  /** Words in a track of their own, which players can show or hide. The pictures stay as they are. */
  readonly subtitles?: readonly Subtitle[] | undefined
}

interface Range { readonly from: number; readonly to: number }

/** A clip in the new video. The lengths say how long its picture and its sound take to come and to go. */
export interface Placed extends Part {
  readonly volume: number
  /** For how long the clip before it is still there. */
  readonly blend: number
  readonly pictureIn: number
  readonly pictureOut: number
  readonly soundIn: number
  readonly soundOut: number
}

const NAMES = ['volume', 'blend', 'fadeIn', 'fadeOut', 'soundIn', 'soundOut'] as const

/** Whether nothing is done to a clip besides cutting it. */
export const isPlain = (clip: Effects): boolean => soundsPlain(clip) && !clip.captions?.length && !clip.subtitles?.length

/** Whether its sound can stay as it is. */
export const soundsPlain = (clip: Effects): boolean => NAMES.every(name => (name === 'volume' ? (clip.volume ?? 1) === 1 : !clip[name]))

/** The effects as they are possible: between two clips there is one, and it leaves the other half of a clip alone. */
export function limited<C extends Range & Effects>(clips: readonly C[]): (C & Required<Effects>)[] {
  for (const clip of clips) for (const name of NAMES) {
    const value = clip[name] ?? 0
    if (!(value >= 0 && value < Infinity)) throw new RangeError(`${name} has to be a number from 0 on, not ${value}.`)
  }
  for (const { from, to } of clips.flatMap(({ captions = [], subtitles = [] }) => [...captions, ...subtitles])) {
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new RangeError(`Words have to be there from one time until another, not from ${from} until ${to}.`)
  }
  for (const clip of clips) clip.captions?.forEach(checkStyle)
  const half = ({ from, to }: Range) => (to - from) / 2
  const blends = clips.map((clip, i) => (i > 0 ? Math.min(clip.blend ?? 0, half(clip), half(clips[i - 1]!)) : 0))
  return clips.map((clip, i) => {
    const atMost = (length = 0) => Math.min(length, half(clip))
    return {
      ...clip,
      volume: clip.volume ?? 1,
      blend: blends[i]!,
      fadeIn: blends[i] ? 0 : atMost(clip.fadeIn),
      fadeOut: blends[i + 1] ? 0 : atMost(clip.fadeOut),
      soundIn: atMost(clip.soundIn),
      soundOut: atMost(clip.soundOut),
      captions: (clip.captions ?? []).filter(({ text }) => text.trim()),
      subtitles: clip.subtitles ?? [],
    }
  })
}

/** Says where in the new video each clip begins. */
export function placed<C extends Range & Required<Effects>>(clips: readonly C[]): (C & Placed)[] {
  let end = 0
  return clips.map((clip, i) => {
    const { from, to, blend, fadeIn, fadeOut } = clip
    const next = clips[i + 1]?.blend ?? 0
    const at = end - blend
    end = at + to - from
    const [pictureIn, pictureOut] = [Math.max(blend, fadeIn), Math.max(next, fadeOut)]
    return { ...clip, at, pictureIn, pictureOut, soundIn: Math.max(pictureIn, clip.soundIn), soundOut: Math.max(pictureOut, clip.soundOut) }
  })
}

/** Blends are limited to half a clip, so clip ends stay in order too. */
export function onScreenAt<C extends Range & { readonly at: number }>(plan: readonly C[], time: number, lead = 0): C[] {
  let first = 0
  let end = plan.length
  while (first < end) {
    const middle = (first + end) >>> 1
    const part = plan[middle]!
    const ended = lead ? time >= part.at + part.to - part.from - lead : time - part.at >= part.to - part.from
    if (ended) first = middle + 1
    else end = middle
  }
  while (end < plan.length && plan[end]!.at - lead <= time) end++
  return plan.slice(first, end)
}

const rise = (time: number, length: number): number => (length > 0 ? Math.min(1, Math.max(0, time / length)) : 1)

/**
 * How much there is of a picture that is shown from `begin` until `end`, in seconds from the start of its
 * clip. It is what there is of it at its darkest, so that the first and the last picture can be black.
 */
export const pictureLevel = ({ from, to, pictureIn, pictureOut }: Placed, begin: number, end = begin): number =>
  rise(begin, pictureIn) * rise(to - from - end, pictureOut)

/** Two sounds that change places are together as loud as one with this curve, and not with a straight line. */
const curve = (level: number): number => Math.sin((level * Math.PI) / 2)

/** How loud a clip is `time` seconds from its start. */
export const soundLevel = ({ from, to, volume, soundIn, soundOut }: Placed, time: number): number =>
  volume * curve(rise(time, soundIn)) * curve(rise(to - from - time, soundOut))

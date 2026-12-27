// Puts subtitles into the new video that players can show or hide.
import { box, join, numbers } from './boxes.ts'
import type { Subtitle } from './captions.ts'
import type { Placed } from './effects.ts'

type Clip = Pick<Placed, 'from' | 'to' | 'at' | 'blend'> & { readonly subtitles: readonly Subtitle[] }

/** Ticks per second of the track. */
export const SUBTITLE_SCALE = 1000

const inTicks = (seconds: number): number => Math.round(seconds * SUBTITLE_SCALE) / SUBTITLE_SCALE

/**
 * What there is to read in the new video, one text after the other. Those that are there at the same
 * time become one, as a track shows one at a time. Those of a clip that comes in wait until the clip
 * before it is gone.
 */
export function linedUp(clips: readonly Clip[]): Subtitle[] {
  const moved = clips.flatMap(({ from, to, at, blend, subtitles }) => subtitles.map(({ text, ...one }) => ({
    from: inTicks(Math.max(one.from, from + blend) - from + at), to: inTicks(Math.min(one.to, to) - from + at), text: text.trim(),
  })).filter(one => one.text && one.to > one.from))
  const edges = [...new Set(moved.flatMap(({ from, to }) => [from, to]))].sort((a, b) => a - b)
  return edges.slice(0, -1).reduce<Subtitle[]>((all, from, i) => {
    const text = moved.filter(one => one.from <= from && one.to > from).map(one => one.text).join('\n')
    const [last, to] = [all.at(-1), edges[i + 1]!]
    if (!text) return all
    return last?.to === from && last.text === text ? [...all.slice(0, -1), { ...last, to }] : [...all, { from, to, text }]
  }, [])
}

const bytes = (...values: readonly number[]): Uint8Array<ArrayBuffer> => Uint8Array.of(...values)
const letters = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const short = (...values: readonly number[]): Uint8Array<ArrayBuffer> => bytes(...values.flatMap(value => [(value >> 8) & 255, value & 255]))

/** Its length in bytes has to fit into 16 bits. */
const LONGEST = 0xffff / 3
/** A text as a tx3g track stores it. */
export function textSample(text: string): Uint8Array<ArrayBuffer> {
  const stored = letters(text.slice(0, LONGEST))
  return join(short(stored.length), stored)
}

const SHOWN = 3
/** In front of the pictures, and one of several tracks of which a player shows only one. */
const LAYER_AND_GROUP = 0xffff0003
const ONE = 0x10000
const NO_LANGUAGE = 0x55c40000
/** The lowest part of the picture. */
const HEIGHT = 0.2
const LETTER_HEIGHT = 0.05
const FONT = 'Sans-Serif'

/** The contents of the box of a new subtitle track, still without texts. `width` and `height` are those of the picture as it is shown. */
export function subtitleTrackBody(width: number, height: number): Uint8Array {
  const [wide, high] = [Math.round(width), Math.round(height * HEIGHT)]
  const matrix = numbers(ONE, 0, 0, 0, ONE, 0, 0, Math.round(height - high) * ONE, 0x40000000)
  const head = join(numbers(SHOWN, 0, 0, 0, 0, 0, 0, 0, LAYER_AND_GROUP, 0), matrix, numbers(wide * ONE, high * ONE))
  const style = join(short(0, 0, 1), bytes(0, Math.min(255, Math.round(height * LETTER_HEIGHT)), 255, 255, 255, 255))
  const [CENTER, BOTTOM] = [1, 255]
  const entry = join(
    numbers(0), short(0, 1), numbers(0), bytes(CENTER, BOTTOM, 0, 0, 0, 0), short(0, 0, high, wide), style,
    box('ftab', short(1, 1), bytes(FONT.length), letters(FONT)),
  )
  return join(
    box('tkhd', head),
    box('mdia',
      box('mdhd', numbers(0, 0, 0, SUBTITLE_SCALE, 0, NO_LANGUAGE)),
      box('hdlr', numbers(0, 0), letters('sbtl'), numbers(0, 0, 0), bytes(0)),
      box('minf',
        box('nmhd', numbers(0)),
        box('dinf', box('dref', numbers(0, 1), box('url ', numbers(1)))),
        box('stbl', box('stsd', numbers(0, 1), box('tx3g', entry))),
      ),
    ),
  )
}

/** The same as a WebVTT file, in which an empty line would end a text. No letter is written in another way, as for plain text. */
export function toVtt(subtitles: readonly Subtitle[]): string {
  const clock = (seconds: number) => {
    const all = Math.round(seconds * 1000)
    const digits = (value: number, count: number) => String(value).padStart(count, '0')
    return `${digits(Math.floor(all / 3.6e6), 2)}:${digits(Math.floor(all / 6e4) % 60, 2)}:${digits(Math.floor(all / 1000) % 60, 2)}.${digits(all % 1000, 3)}`
  }
  return ['WEBVTT', ...subtitles.map(({ from, to, text }) => `${clock(from)} --> ${clock(to)}\n${text.replace(/\n\s*\n/g, '\n')}`)].join('\n\n') + '\n\n'
}

/** Where the list of tracks of an MKV file is, which comes before the pictures. */
const LONGEST_HEAD = 2 ** 20
const [CODEC_ID, EMPTY, SIZE] = [0x86, 0xec, 0x80]
const idOf = (codec: string): Uint8Array<ArrayBuffer> => join(bytes(CODEC_ID, SIZE + codec.length), letters(codec))
const VTT_ID = idOf('S_TEXT/WEBVTT')
/** As long as the other one with the empty element behind it. */
const PLAIN_ID = join(idOf('S_TEXT/UTF8'), bytes(EMPTY, SIZE))

/** An MKV file in which the subtitles are called plain text, which more players know than WebVTT. */
export async function withPlainTexts(file: Blob): Promise<Blob> {
  const head = new Uint8Array(await file.slice(0, LONGEST_HEAD).arrayBuffer())
  const at = head.findIndex((_, i) => VTT_ID.every((byte, n) => head[i + n] === byte))
  if (at < 0) throw new Error('The subtitles are not where they should be.')
  return new Blob([file.slice(0, at), PLAIN_ID, file.slice(at + VTT_ID.length)], { type: file.type })
}

import type { Placed } from './effects.ts'

/** One coded piece of sound. Times are in seconds. */
export interface Sound {
  readonly timestamp: number
  readonly duration: number
}

/** Finds pieces of sound in a track. */
export interface Sounds<S extends Sound> {
  /** The last piece that begins at or before `time`, or else the first one. */
  at(time: number): Promise<S | null>
  after(sound: S): Promise<S | null>
}

/** A part of the new video: what one of the videos shows from `from` until `to`, and when it begins in the new video. */
export interface Part {
  readonly from: number
  readonly to: number
  readonly at: number
}

/** The sound of the new video from `from` until `to`: that of one clip as it is, or if `clip` is null, sound made anew. */
export interface Stretch {
  readonly clip: number | null
  readonly from: number
  readonly to: number
}

/** Makes new sound. */
export interface Mixer<M extends Sound> {
  /** How long each new piece is. */
  readonly length: number
  /**
   * As many pieces as asked for, of which the first begins at `from` in the new video. `shifts` says for
   * each clip how much later it is heard there than in its source.
   */
  pieces(from: number, count: number, shifts: readonly number[]): AsyncIterable<M>
}

const TOLERANCE = 1e-6

/** Which sound can stay as it is. A clip whose sound has another form than that of the new video cannot be copied. */
export function stretchesOf(clips: readonly Placed[], canCopy: (clip: number) => boolean): Stretch[] {
  const copied = clips.flatMap(({ from, to, at, volume, soundIn, soundOut }, clip) => {
    const one = { clip, from: at + soundIn, to: at + to - from - soundOut }
    return canCopy(clip) && volume === 1 && one.to > one.from + TOLERANCE ? [one] : []
  })
  const last = clips.at(-1)!
  const ends = [...copied.map(({ from }) => from), last.at + last.to - last.from]
  return ends.flatMap((end, i) => {
    const from = copied[i - 1]?.to ?? 0
    return [...(end > from + TOLERANCE ? [{ clip: null, from, to: end }] : []), ...(copied[i] ? [copied[i]] : [])]
  })
}

/** The piece that begins nearest to `time`, or the next one if there is a gap. */
async function pieceNear<S extends Sound>(sounds: Sounds<S>, time: number): Promise<S | null> {
  const sound = await sounds.at(time)
  return sound && sound.timestamp + sound.duration / 2 < time ? sounds.after(sound) : sound
}

type Placement<S, C> = { readonly sound: S; readonly clip: C; readonly time: number; readonly duration: number }

/**
 * The pieces of sound for the new video and when each begins there. A piece lasts about 20 ms and is never
 * split, so the sound of a clip can be off by half a piece. The difference does not add up from clip to
 * clip, and a gap in the sound stays as long as it was. Where sound is copied on one side and made on the
 * other, both are off by the same time, so that nobody hears where one goes over into the other.
 */
export async function* soundsOf<S extends Sound, M extends Sound>(
  clips: readonly Part[], stretches: readonly Stretch[], soundsIn: (clip: number) => Sounds<S>, mixer: Mixer<M> | null,
): AsyncGenerator<Placement<S, number> | Placement<M, null>> {
  let written = 0
  const shifts = clips.map(({ from, at }) => at - from)
  for (const [i, { clip, from, to }] of stretches.entries()) {
    if (clip === null) {
      const { length } = mixer!
      const start = from - written > length ? from : written
      const next = stretches[i + 1]?.clip ?? null
      const piece = next === null ? null : await pieceNear(soundsIn(next), to - shifts[next]!)
      const goesOn = piece !== null && Math.abs(piece.timestamp + shifts[next!]! - to) <= piece.duration
      const end = goesOn ? piece.timestamp + shifts[next!]! : to
      const count = Math.max(0, Math.round((end - start) / length))
      if (goesOn) shifts[next!] = start + count * length - piece.timestamp
      let time = start
      for await (const sound of mixer!.pieces(start, count, shifts)) {
        yield { sound, clip, time, duration: length }
        time += length
      }
      written = time
      continue
    }
    const sounds = soundsIn(clip)
    const shift = shifts[clip]!
    let sound = await pieceNear(sounds, written - shift)
    // What is missing at the end of the clip before is not filled with what this one leaves out.
    if (sound && from - written > sound.duration) sound = await pieceNear(sounds, from - shift)
    if (!sound) continue
    // Move the whole clip a little, so that its first piece follows the piece before it.
    const isLate = sound.timestamp + shift - written > sound.duration
    const move = isLate ? shift : written - sound.timestamp
    shifts[clip] = move
    while (sound) {
      const { timestamp, duration }: Sound = sound
      const time = timestamp + move
      if (time > to - duration / 2) break
      yield { sound, clip, time, duration }
      written = time + duration
      sound = await sounds.after(sound)
    }
  }
}

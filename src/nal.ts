// What H.264 and HEVC have in common: pictures and parameter sets consist of NAL units.
import { Bits, escape, pack, ueText, unescape } from './bits.ts'
import { CannotCut } from './errors.ts'

/** Aspect ratio, overscan, colors and chroma position, which both store alike, when none is given. */
export const NO_LOOK = '0000'

export function readLook(bits: Bits): { look: string; isFullRange: boolean } {
  const from = bits.at
  let isFullRange = false
  if (bits.bit() && bits.read(8) === 255) bits.skip(32)
  if (bits.bit()) bits.skip(1)
  if (bits.bit()) {
    bits.skip(3)
    isFullRange = bits.bit() === 1
    if (bits.bit()) bits.skip(24)
  }
  if (bits.bit()) {
    bits.ue()
    bits.ue()
  }
  return { look: bits.text(from, bits.at), isFullRange }
}

/** The bits of `bytes` from `from` without those that only fill up the last byte. */
export function contentFrom(bytes: Uint8Array, from: number): string {
  const bits = new Bits(bytes)
  let last = bytes.length * 8 - 1
  while (last > from && bits.text(last, last + 1) === '0') last--
  return bits.text(from, last + 1)
}

/**
 * A free number that takes 8, 16 or no bits more to write than `id`. The coded picture behind it then
 * keeps its place within the bytes, so it can be moved without being read.
 */
export function numberLike(id: number, isTaken: (id: number) => boolean, count = 256): number {
  const length = ueText(id).length
  for (let free = 0; free < count; free++) {
    if ((ueText(free).length - length) % 8 === 0 && !isTaken(free)) return free
  }
  throw new Error('The video uses too many parameter sets.')
}

export const firstFree = (count: number) => (_: number, isTaken: (id: number) => boolean): number => {
  for (let id = 0; id < count; id++) if (!isTaken(id)) return id
  throw new Error('The video uses too many parameter sets.')
}

/** Finds a number for each of `sets` that is not in `taken`. */
export function numberAll(
  sets: readonly { id: number }[], taken: readonly { id: number }[],
  choose: (id: number, isTaken: (id: number) => boolean) => number,
): ReadonlyMap<number, number> {
  return sets.reduce((numbers, { id }) => {
    const used = new Set([...taken.map(one => one.id), ...numbers.values()])
    return new Map([...numbers, [id, choose(id, free => used.has(free))]])
  }, new Map<number, number>())
}

export function numberIn(numbers: ReadonlyMap<number, number>, id: number): number {
  const found = numbers.get(id)
  if (found === undefined) throw new Error('A parameter set of the encoder is missing.')
  return found
}

/** Changes the number that a slice has behind what `skip` skips. */
export function renumber(nal: Uint8Array, skip: (bits: Bits) => void, numbers: ReadonlyMap<number, number>): Uint8Array {
  const bytes = unescape(nal)
  const bits = new Bits(bytes)
  skip(bits)
  const from = bits.at
  const id = numberIn(numbers, bits.ue())
  const rest = Math.ceil(bits.at / 8)
  const head = pack(bits.text(0, from) + ueText(id) + bits.text(bits.at, rest * 8))
  const joined = new Uint8Array(head.length + bytes.length - rest)
  joined.set(head)
  joined.set(bytes.subarray(rest), head.length)
  return escape(joined)
}

/** The NAL units of one picture as MP4 and MKV store it. */
export function split(data: Uint8Array, lengthSize: number): Uint8Array[] {
  const nals: Uint8Array[] = []
  let at = 0
  while (at + lengthSize <= data.length) {
    let size = 0
    for (let i = 0; i < lengthSize; i++) size = size * 256 + data[at + i]!
    at += lengthSize
    if (at + size > data.length) throw new CannotCut('damaged', 'A picture of the video is damaged.')
    if (size > 0) nals.push(data.subarray(at, at + size))
    at += size
  }
  return nals
}

export function join(nals: readonly Uint8Array[], lengthSize: number): Uint8Array {
  const out = new Uint8Array(nals.reduce((sum, nal) => sum + lengthSize + nal.length, 0))
  let at = 0
  for (const nal of nals) {
    for (let i = 0; i < lengthSize; i++) out[at + i] = Math.floor(nal.length / 256 ** (lengthSize - 1 - i))
    out.set(nal, at + lengthSize)
    at += lengthSize + nal.length
  }
  return out
}

/** The bytes of a decoder record. */
export function bytesOf(record: AllowSharedBufferSource, least: number): Uint8Array {
  const bytes = ArrayBuffer.isView(record) ? new Uint8Array(record.buffer, record.byteOffset, record.byteLength) : new Uint8Array(record)
  if (bytes.length < least) throw new CannotCut('damaged', 'The data that describes the video is damaged.')
  return bytes
}

/** `count` NAL units from `from`, each behind its size in two bytes. */
export function readList(bytes: Uint8Array, from: number, count: number): { nals: Uint8Array[]; end: number } {
  const nals: Uint8Array[] = []
  let at = from
  for (let i = 0; i < count; i++) {
    const size = (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0)
    nals.push(bytes.slice(at + 2, at + 2 + size))
    at += 2 + size
  }
  return { nals, end: at }
}

export const writeList = (nals: readonly Uint8Array[]): number[] => nals.flatMap(nal => [nal.length >> 8, nal.length & 255, ...nal])

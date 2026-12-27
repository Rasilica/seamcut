// The parts of HEVC that have to be read and changed to put the pictures of two encoders into one track.
import { Bits, escape, pack, ueText, unescape } from './bits.ts'
import { bytesOf, contentFrom, NO_LOOK, readList, readLook, renumber, writeList } from './nal.ts'

/** A sequence parameter set: what is the same for the whole video. */
export interface Sps {
  bytes: Uint8Array
  id: number
  /** Profile, tier, compatibility and constraints as bits. */
  profile: string
  level: number
  /** 1 is 4:2:0. */
  chroma: number
  depth: number
  /** Without the pixels at the edges that are not shown. */
  width: number
  height: number
  isProgressive: boolean
  /** Aspect ratio, overscan, colors and chroma position, as bits. */
  look: string
  idAt: number
  idEnd: number
  vuiAt: number
}

/** A picture parameter set. */
export interface Pps {
  bytes: Uint8Array
  id: number
  spsId: number
  end: number
}

/** NAL units of one type. */
interface List {
  type: number
  /** Whether there are none of this type among the pictures. */
  isComplete: boolean
  nals: Uint8Array[]
}

/** What an MP4 or MKV file keeps outside the pictures. */
export interface Config {
  lengthSize: number
  bytes: Uint8Array
  lists: List[]
}

export const VPS = 32
export const SPS = 33
export const PPS = 34
const FIRST_START = 16
const LAST_START = 23
const CLEAN = 21
const BROKEN = 18
const LAST_SLICE = 31

const HEADER = 16
const PROFILE_BITS = 88
const LEVEL_BITS = 8
const LISTS_AT = 22
const HIGH_TIER = 0x20

const typeOf = (nal: Uint8Array): number => (nal[0]! >> 1) & 63

export const isSlice = (nal: Uint8Array): boolean => typeOf(nal) <= LAST_SLICE

export const isParameterSet = (nal: Uint8Array): boolean => typeOf(nal) >= VPS && typeOf(nal) <= PPS

/** Whether decoding can start afresh at a picture. The ones stored behind but shown before it may need earlier ones. */
export const isStart = (nals: readonly Uint8Array[]): boolean =>
  nals.some(nal => typeOf(nal) >= FIRST_START && typeOf(nal) <= CLEAN)

/**
 * Says that what comes before a picture is another video. Decoders would otherwise go on counting
 * from there. The pictures that are stored behind but shown before it have to be left out.
 */
export const breakLink = (nal: Uint8Array): Uint8Array =>
  typeOf(nal) === CLEAN ? Uint8Array.from(nal, (byte, i) => (i === 0 ? (byte & 0x81) | (BROKEN << 1) : byte)) : nal

const LEVEL_AT = 14

/** The same sequence parameter set with another level. */
export function withOtherLevel(nal: Uint8Array): Uint8Array {
  const bytes = unescape(nal)
  return escape(bytes.map((byte, i) => (i === LEVEL_AT ? byte ^ 1 : byte)))
}

function skipSubLayers(bits: Bits, count: number): void {
  if (count === 0) return
  const has = Array.from({ length: 8 }, () => [bits.bit(), bits.bit()] as const)
  for (const [hasProfile, hasLevel] of has.slice(0, count)) bits.skip(hasProfile * PROFILE_BITS + hasLevel * LEVEL_BITS)
}

function skipScalingLists(bits: Bits): void {
  for (let size = 0; size < 4; size++) for (let list = 0; list < 6; list += size === 3 ? 3 : 1) {
    if (!bits.bit()) {
      bits.ue()
      continue
    }
    if (size > 1) bits.se()
    for (let i = Math.min(64, 16 << (size * 2)); i > 0; i--) bits.se()
  }
}

/** Skips the sets of pictures that others may refer to. Each can be told by the one before it. */
function skipReferences(bits: Bits): void {
  const sets = bits.ue()
  let count = 0
  for (let set = 0; set < sets; set++) {
    if (set > 0 && bits.bit()) {
      bits.skip(1)
      bits.ue()
      let kept = 0
      for (let i = 0; i <= count; i++) if (bits.bit() || bits.bit()) kept++
      count = kept
      continue
    }
    count = bits.ue() + bits.ue()
    for (let i = 0; i < count; i++) {
      bits.ue()
      bits.skip(1)
    }
  }
}

/** Skips how pictures are divided into blocks and predicted. */
function skipTools(bits: Bits, orderBits: number): void {
  for (let i = 0; i < 6; i++) bits.ue()
  if (bits.bit() && bits.bit()) skipScalingLists(bits)
  bits.skip(2)
  if (bits.bit()) {
    bits.skip(8)
    bits.ue()
    bits.ue()
    bits.skip(1)
  }
  skipReferences(bits)
  if (bits.bit()) for (let count = bits.ue(); count > 0; count--) bits.skip(orderBits + 1)
  bits.skip(2)
}

export function parseSps(nal: Uint8Array): Sps {
  const bytes = unescape(nal)
  const bits = new Bits(bytes, HEADER + 4)
  const subLayers = bits.read(3)
  bits.skip(1)
  const profile = bits.text(bits.at, bits.at + PROFILE_BITS)
  bits.skip(PROFILE_BITS)
  const level = bits.read(LEVEL_BITS)
  skipSubLayers(bits, subLayers)
  const idAt = bits.at
  const id = bits.ue()
  const idEnd = bits.at
  const chroma = bits.ue()
  if (chroma === 3) bits.skip(1)
  const [codedWidth, codedHeight] = [bits.ue(), bits.ue()]
  const [left, right, top, bottom] = bits.bit() ? [bits.ue(), bits.ue(), bits.ue(), bits.ue()] : [0, 0, 0, 0]
  const depth = 8 + Math.max(bits.ue(), bits.ue())
  const orderBits = bits.ue() + 4
  for (let i = bits.bit() ? 0 : subLayers; i <= subLayers; i++) {
    bits.ue()
    bits.ue()
    bits.ue()
  }
  skipTools(bits, orderBits)
  const vuiAt = bits.at
  const hasLook = bits.bit() === 1
  const { look } = hasLook ? readLook(bits) : { look: NO_LOOK }
  if (hasLook) bits.skip(1)
  const isProgressive = !hasLook || bits.bit() === 0
  const [unitX, unitY] = [chroma === 1 || chroma === 2 ? 2 : 1, chroma === 1 ? 2 : 1]
  return {
    bytes, id, profile, level, chroma, depth, isProgressive, look, idAt, idEnd, vuiAt,
    width: codedWidth - unitX * (left + right), height: codedHeight - unitY * (top + bottom),
  }
}

export function parsePps(nal: Uint8Array): Pps {
  const bytes = unescape(nal)
  const bits = new Bits(bytes, HEADER)
  return { bytes, id: bits.ue(), spsId: bits.ue(), end: bits.at }
}

const fourBits = (value: number): string => value.toString(2).padStart(4, '0')

/** The number of a video parameter set, which is also in front of each sequence parameter set. */
export const vpsIdOf = (nal: Uint8Array): number => new Bits(nal, HEADER).read(4)

export function renumberVps(nal: Uint8Array, id: number): Uint8Array {
  const bytes = unescape(nal)
  return escape(pack(new Bits(bytes).text(0, HEADER) + fourBits(id) + contentFrom(bytes, HEADER + 4)))
}

/** `sps` under another number. */
export const renumberSps = (sps: Sps, id: number, vpsId: number): Uint8Array => {
  const bits = new Bits(sps.bytes)
  return escape(pack(bits.text(0, HEADER) + fourBits(vpsId) + bits.text(HEADER + 4, sps.idAt) + ueText(id) + contentFrom(sps.bytes, sps.idEnd)))
}

/**
 * `sps` under another number and with the look of another one. Of the rest that can follow, nothing
 * matters: there is no picture structure, no timing, no limit and, in these profiles, no extension.
 */
export function disguiseSps(sps: Sps, id: number, vpsId: number, look: string): Uint8Array {
  const bits = new Bits(sps.bytes)
  return escape(pack(
    bits.text(0, HEADER) + fourBits(vpsId) + bits.text(HEADER + 4, sps.idAt) + ueText(id) + bits.text(sps.idEnd, sps.vuiAt) +
    '1' + look + '000' + '0' + '0' + '0' + '0' + '1'))
}

export const renumberPps = (pps: Pps, id: number, spsId: number): Uint8Array =>
  escape(pack(new Bits(pps.bytes).text(0, HEADER) + ueText(id) + ueText(spsId) + contentFrom(pps.bytes, pps.end)))

/** Points a slice at the picture parameter set with another number. */
export function renumberSlice(nal: Uint8Array, numbers: ReadonlyMap<number, number>): Uint8Array {
  const isAtStart = typeOf(nal) >= FIRST_START && typeOf(nal) <= LAST_START
  return renumber(nal, bits => bits.skip(HEADER + (isAtStart ? 2 : 1)), numbers)
}

/** Reads an HEVCDecoderConfigurationRecord. */
export function parseConfig(record: AllowSharedBufferSource): Config {
  const bytes = bytesOf(record, LISTS_AT + 1)
  const lists: List[] = []
  let at = LISTS_AT + 1
  for (let count = bytes[LISTS_AT]!; count > 0; count--) {
    const { nals, end } = readList(bytes, at + 3, (bytes[at + 1] ?? 0) * 256 + (bytes[at + 2] ?? 0))
    lists.push({ type: (bytes[at] ?? 0) & 63, isComplete: (bytes[at] ?? 0) >= 128, nals })
    at = end
  }
  return { lengthSize: (bytes[21]! & 3) + 1, bytes, lists }
}

export const nalsOf = ({ lists }: Config, type: number): Uint8Array[] => lists.flatMap(list => (list.type === type ? list.nals : []))

/** The record of `source` with other parameter sets. It may only promise what is true for all of them. */
export function writeConfig(source: Config, sets: ReadonlyMap<number, readonly Uint8Array[]>): Uint8Array {
  const all = sets.get(SPS)!.map(parseSps)
  // The profile is the one of the source. Flags stay where all sets have them.
  const flags = Array.from({ length: 10 }, (_, i) =>
    all.reduce((kept, { profile }) => kept & parseInt(profile.slice(8 + i * 8, 16 + i * 8), 2), 255))
  const head = source.bytes.slice(0, LISTS_AT + 1)
  if (all.some(({ profile }) => profile[2] === '1')) head[1]! |= HIGH_TIER
  head.set(flags, 2)
  head[12] = Math.max(...all.map(({ level }) => level))
  head.set([0xf0, 0, 0xfc], 13) // Nothing is known about how the pictures can be decoded in parallel.
  head[LISTS_AT] = sets.size
  return Uint8Array.from([...head, ...[...sets].flatMap(([type, nals]) => {
    const isComplete = source.lists.every(list => list.type !== type || list.isComplete)
    return [(isComplete ? 0x80 : 0) | type, nals.length >> 8, nals.length & 255, ...writeList(nals)]
  })])
}

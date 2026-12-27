// The parts of H.264 that have to be read and changed to put the pictures of two encoders into one track.
import { Bits, escape, pack, ueText, unescape } from './bits.ts'
import { bytesOf, contentFrom, NO_LOOK, readList, readLook, renumber, writeList } from './nal.ts'

/** A sequence parameter set: what is the same for the whole video. */
export interface Sps {
  bytes: Uint8Array
  id: number
  profile: number
  constraints: number
  level: number
  /** 1 is 4:2:0. */
  chroma: number
  depth: number
  references: number
  width: number
  height: number
  crop: string
  isProgressive: boolean
  isFullRange: boolean
  /** Aspect ratio, overscan, colors, chroma position and timing, as bits. */
  look: string
  /** How many pictures can be stored before one that is shown earlier. */
  reordered: number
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

/** What an MP4 or MKV file keeps outside the pictures. */
export interface Config {
  lengthSize: number
  sps: Uint8Array[]
  pps: Uint8Array[]
}

const SLICE = 1
const IDR = 5
const TIMING_BITS = 65
const PROFILES_WITH_CHROMA = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]
const PROFILES_WITH_CONFIG_EXTENSION = [100, 110, 122, 144]

const SPS = 7
const PPS = 8

const typeOf = (nal: Uint8Array): number => nal[0]! & 31

export const isSlice = (nal: Uint8Array): boolean => typeOf(nal) === SLICE || typeOf(nal) === IDR

export const isParameterSet = (nal: Uint8Array): boolean => typeOf(nal) === SPS || typeOf(nal) === PPS

export const isIdr = (nals: readonly Uint8Array[]): boolean => nals.some(nal => typeOf(nal) === IDR)

function skipScalingList(bits: Bits, size: number): void {
  let last = 8
  let next = 8
  for (let i = 0; i < size; i++) {
    if (next !== 0) next = (last + bits.se() + 256) % 256
    if (next !== 0) last = next
  }
}

/** Chroma format and bit depth, which only some profiles store. */
function readFormat(bits: Bits, profile: number): { chroma: number; depth: number } {
  if (!PROFILES_WITH_CHROMA.includes(profile)) return { chroma: 1, depth: 8 }
  const chroma = bits.ue()
  if (chroma === 3) bits.skip(1)
  const depth = 8 + Math.max(bits.ue(), bits.ue())
  bits.skip(1)
  if (bits.bit()) {
    const lists = chroma === 3 ? 12 : 8
    for (let i = 0; i < lists; i++) if (bits.bit()) skipScalingList(bits, i < 6 ? 16 : 64)
  }
  return { chroma, depth }
}

function skipOrder(bits: Bits): void {
  const kind = bits.ue()
  if (kind === 0) bits.ue()
  if (kind !== 1) return
  bits.skip(1)
  bits.se()
  bits.se()
  for (let count = bits.ue(); count > 0; count--) bits.se()
}

/** Skips the description of a hypothetical decoder. */
function skipDecoder(bits: Bits): boolean {
  if (!bits.bit()) return false
  const count = bits.ue() + 1
  bits.skip(8)
  for (let i = 0; i < count; i++) {
    bits.ue()
    bits.ue()
    bits.skip(1)
  }
  bits.skip(20)
  return true
}

function readUsability(bits: Bits): { look: string; isFullRange: boolean; reordered: number } {
  if (!bits.bit()) return { look: NO_LOOK + '0', isFullRange: false, reordered: 0 }
  const { look, isFullRange } = readLook(bits)
  const from = bits.at
  if (bits.bit()) bits.skip(TIMING_BITS)
  const timing = bits.text(from, bits.at)
  const decoders = [skipDecoder(bits), skipDecoder(bits)]
  bits.skip(decoders.some(Boolean) ? 2 : 1)
  if (!bits.bit()) return { look: look + timing, isFullRange, reordered: 0 }
  bits.skip(1)
  for (let i = 0; i < 4; i++) bits.ue()
  return { look: look + timing, isFullRange, reordered: bits.ue() }
}

export function parseSps(nal: Uint8Array): Sps {
  const bytes = unescape(nal)
  const bits = new Bits(bytes, 8)
  const profile = bits.read(8)
  const constraints = bits.read(8)
  const level = bits.read(8)
  const idAt = bits.at
  const id = bits.ue()
  const idEnd = bits.at
  const { chroma, depth } = readFormat(bits, profile)
  bits.ue()
  skipOrder(bits)
  const references = bits.ue()
  bits.skip(1)
  const width = (bits.ue() + 1) * 16
  const rows = bits.ue() + 1
  const isProgressive = bits.bit() === 1
  if (!isProgressive) bits.skip(1)
  bits.skip(1)
  const crop = bits.bit() ? [bits.ue(), bits.ue(), bits.ue(), bits.ue()].join() : '0,0,0,0'
  const vuiAt = bits.at
  const height = rows * 16 * (isProgressive ? 1 : 2)
  return {
    bytes, id, profile, constraints, level, chroma, depth, references, width, height, crop, isProgressive,
    idAt, idEnd, vuiAt, ...readUsability(bits),
  }
}

export function parsePps(nal: Uint8Array): Pps {
  const bytes = unescape(nal)
  const bits = new Bits(bytes, 8)
  return { bytes, id: bits.ue(), spsId: bits.ue(), end: bits.at }
}

/** `sps` under another number. */
export const renumberSps = (sps: Sps, id: number): Uint8Array =>
  escape(pack(new Bits(sps.bytes).text(0, sps.idAt) + ueText(id) + contentFrom(sps.bytes, sps.idEnd)))

/**
 * `sps` under another number and with the look of `source`. It has the same limits for reordering as
 * well: FFmpeg would leave out pictures if it had to begin waiting for others in the middle.
 */
export function disguiseSps(sps: Sps, id: number, { look, reordered }: Sps): Uint8Array {
  const bits = new Bits(sps.bytes)
  const kept = Math.max(sps.references, reordered, 1)
  // No hypothetical decoder and no picture structure.
  const limits = '000' + '1' + '1' + [0, 0, 16, 16, reordered, kept].map(ueText).join('')
  return escape(pack(bits.text(0, sps.idAt) + ueText(id) + bits.text(sps.idEnd, sps.vuiAt) + '1' + look + limits + '1'))
}

export const renumberPps = (pps: Pps, id: number, spsId: number): Uint8Array =>
  escape(pack(new Bits(pps.bytes).text(0, 8) + ueText(id) + ueText(spsId) + contentFrom(pps.bytes, pps.end)))

/** Points a slice at the picture parameter set with another number. */
export function renumberSlice(nal: Uint8Array, numbers: ReadonlyMap<number, number>): Uint8Array {
  return renumber(nal, bits => {
    bits.skip(8)
    bits.ue()
    bits.ue()
  }, numbers)
}

/** Reads an AVCDecoderConfigurationRecord. */
export function parseConfig(record: AllowSharedBufferSource): Config {
  const data = bytesOf(record, 7)
  const sps = readList(data, 6, data[5]! & 31)
  const pps = readList(data, sps.end + 1, data[sps.end] ?? 0)
  return { lengthSize: (data[4]! & 3) + 1, sps: sps.nals, pps: pps.nals }
}

export function writeConfig({ lengthSize, sps, pps }: Config): Uint8Array {
  const all = sps.map(parseSps)
  const top = all.reduce((a, b) => (b.profile > a.profile ? b : a))
  const level = Math.max(...all.map(one => one.level))
  const depth = 0xf8 | (top.depth - 8)
  return Uint8Array.from([
    1, top.profile, top.constraints, level, 0xfc | (lengthSize - 1),
    0xe0 | sps.length, ...writeList(sps),
    pps.length, ...writeList(pps),
    ...(PROFILES_WITH_CONFIG_EXTENSION.includes(top.profile) ? [0xfc | top.chroma, depth, depth, 0] : []),
  ])
}

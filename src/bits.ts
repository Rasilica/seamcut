import { CannotCut } from './errors.ts'

/** Reads single bits and the variable-length numbers of H.264 and HEVC. */
export class Bits {
  readonly bytes: Uint8Array
  at: number

  constructor(bytes: Uint8Array, at = 0) {
    this.bytes = bytes
    this.at = at
  }

  bit(): number {
    const byte = this.bytes[this.at >> 3]
    if (byte === undefined) throw new CannotCut('damaged', 'The data of the video ends too early.')
    return (byte >> (7 - (this.at++ & 7))) & 1
  }

  read(count: number): number {
    let value = 0
    for (let i = 0; i < count; i++) value = value * 2 + this.bit()
    return value
  }

  skip(count: number): void {
    this.at += count
  }

  ue(): number {
    let zeros = 0
    while (!this.bit()) if (++zeros > 31) throw new CannotCut('damaged', 'The data of the video is damaged.')
    return 2 ** zeros - 1 + this.read(zeros)
  }

  se(): number {
    const value = this.ue()
    return value % 2 ? (value + 1) / 2 : -value / 2
  }

  /** The bits from `from` until `to` as a text of 0 and 1. */
  text(from: number, to: number): string {
    const reader = new Bits(this.bytes, from)
    let text = ''
    while (reader.at < to) text += reader.bit()
    return text
  }
}

/** A number as `Bits.ue` reads it. */
export const ueText = (value: number): string => {
  const digits = (value + 1).toString(2)
  return '0'.repeat(digits.length - 1) + digits
}

/** Turns a text of 0 and 1 into bytes, with zeros at the end where a byte is not full. */
export const pack = (text: string): Uint8Array =>
  Uint8Array.from({ length: Math.ceil(text.length / 8) }, (_, i) => parseInt(text.slice(i * 8, i * 8 + 8).padEnd(8, '0'), 2))

/** Removes the bytes that keep start codes out of a NAL unit. */
export function unescape(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length)
  let size = 0
  let zeros = 0
  for (const byte of nal) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    out[size++] = byte
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return out.slice(0, size)
}

/** The opposite of `unescape`. */
export function escape(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(bytes.length * 1.5) + 1)
  let size = 0
  let zeros = 0
  for (const byte of bytes) {
    if (zeros >= 2 && byte <= 3) {
      out[size++] = 3
      zeros = 0
    }
    out[size++] = byte
    zeros = byte === 0 ? zeros + 1 : 0
  }
  if (zeros > 0) out[size++] = 3
  return out.slice(0, size)
}

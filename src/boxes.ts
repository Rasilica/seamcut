/** A piece of an MP4 or MOV file, which consists of named boxes that can contain others. */
export interface Box {
  readonly type: string
  /** The whole box, with its size and name. */
  readonly bytes: Uint8Array
  readonly body: Uint8Array
}

const LARGE = 2 ** 32

export const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

export function join(...pieces: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0))
  let at = 0
  for (const piece of pieces) {
    out.set(piece, at)
    at += piece.length
  }
  return out
}

const nameOf = (bytes: Uint8Array, at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4))

/** The name of the box at the beginning of `bytes`, where its contents begin and where it ends. */
export function readHead(bytes: Uint8Array): { type: string; head: number; size: number } | null {
  if (bytes.length < 8) return null
  const view = viewOf(bytes)
  const size = view.getUint32(0)
  const type = nameOf(bytes, 4)
  if (size === 1) return bytes.length < 16 ? null : { type, head: 16, size: Number(view.getBigUint64(8)) }
  return { type, head: 8, size: size === 0 ? Infinity : size }
}

export function boxesIn(bytes: Uint8Array): Box[] {
  const boxes: Box[] = []
  let at = 0
  for (;;) {
    const rest = bytes.subarray(at)
    const found = readHead(rest)
    // MOV files may end a list of boxes with a zero.
    if (!found || found.size === Infinity || found.size < found.head || found.size > rest.length) return boxes
    boxes.push({ type: found.type, bytes: rest.subarray(0, found.size), body: rest.subarray(found.head, found.size) })
    at += found.size
  }
}

export const find = (bytes: Uint8Array, ...path: readonly string[]): Uint8Array | null =>
  path.reduce<Uint8Array | null>((body, type) => (body && boxesIn(body).find(box => box.type === type)?.body) ?? null, bytes)

export function box(type: string, ...contents: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const size = contents.reduce((sum, piece) => sum + piece.length, 8)
  if (size >= LARGE) throw new Error('The new video needs a table that is too large.')
  return join(numbers(size), Uint8Array.from(type, letter => letter.charCodeAt(0)), ...contents)
}

/** Numbers of 32 bits. */
export const numbers = (...values: readonly number[]): Uint8Array<ArrayBuffer> => numberList(values)

/** The same for lists that are too long to be arguments. */
export function numberList(values: readonly number[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(values.length * 4)
  const view = viewOf(out)
  values.forEach((value, i) => view.setUint32(i * 4, value))
  return out
}

/** Numbers of 64 bits. */
export function longNumberList(values: readonly number[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(values.length * 8)
  const view = viewOf(out)
  values.forEach((value, i) => view.setBigUint64(i * 8, BigInt(value)))
  return out
}

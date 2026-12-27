import { writeTo } from './scratch.ts'

/** Where some bytes of the new file are. */
export interface Slice {
  /** Null stands for the store. */
  readonly file: Blob | null
  readonly offset: number
  readonly size: number
}

const BLOCK = 16 * 2 ** 20

/** Keeps everything that is made anew: in a file of the browser if there is one, or else in memory. */
export class Store {
  private readonly scratch: FileSystemFileHandle | undefined
  private readonly blobs: Blob[] = []
  private writer: Awaited<ReturnType<typeof openWriter>> | null = null
  private waiting: Uint8Array[] = []
  private waitingSize = 0
  private size = 0

  constructor(scratch?: FileSystemFileHandle) {
    this.scratch = scratch
  }

  async add(data: Uint8Array): Promise<Slice> {
    const slice = { file: null, offset: this.size, size: data.length }
    this.waiting.push(data)
    this.waitingSize += data.length
    this.size += data.length
    if (this.waitingSize >= BLOCK) await this.flush()
    return slice
  }

  async finish(): Promise<Blob> {
    await this.flush()
    if (!this.writer) return new Blob(this.blobs)
    await this.writer.close()
    this.writer = null
    return this.scratch!.getFile()
  }

  /** Has to be called when `finish` is not. */
  async abandon(): Promise<void> {
    await this.writer?.abort()
    this.writer = null
  }

  private async flush(): Promise<void> {
    if (!this.waitingSize) return
    const block = new Blob(this.waiting as BlobPart[])
    const position = this.size - this.waitingSize
    this.waiting = []
    this.waitingSize = 0
    if (!this.scratch) return void this.blobs.push(block)
    this.writer ??= await openWriter(this.scratch)
    await this.writer.write({ type: 'write', data: new Uint8Array(await block.arrayBuffer()), position })
  }
}

const openWriter = async (scratch: FileSystemFileHandle) => (await writeTo(scratch)).getWriter()

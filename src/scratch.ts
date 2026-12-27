import type { StreamTargetChunk } from 'mediabunny'

/** Only workers have this, so it is missing from the types of pages. */
interface SyncFile {
  truncate(size: number): void
  write(data: Uint8Array, options: { at: number }): number
  close(): void
}

/** Writes to a file in the browser's own storage. In a worker nothing of it stays in memory. */
export async function writeTo(handle: FileSystemFileHandle): Promise<WritableStream<StreamTargetChunk>> {
  if (!('createSyncAccessHandle' in handle)) return handle.createWritable()
  const file = await (handle as { createSyncAccessHandle(): Promise<SyncFile> }).createSyncAccessHandle()
  try {
    file.truncate(0)
  } catch (error) {
    file.close()
    throw error
  }
  return new WritableStream<StreamTargetChunk>({
    write: ({ data, position }) => {
      if (file.write(data, { at: position }) < data.length) throw new DOMException('No space is left.', 'QuotaExceededError')
    },
    close: () => file.close(),
    abort: () => file.close(),
  })
}

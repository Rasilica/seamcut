export type Reason =
  | 'no-video' | 'codec' | 'container' | 'interlaced' | 'format' | 'sound' | 'encoder' | 'colors' | 'damaged' | 'edits' | 'nothing'

/** Why a video cannot be cut. `reason` is for programs, the message for people. */
export class CannotCut extends Error {
  readonly reason: Reason
  /** The name of the codec, where that is the reason. */
  readonly codec: string | null

  constructor(reason: Reason, message: string, codec: string | null = null) {
    super(message)
    this.name = 'CannotCut'
    this.reason = reason
    this.codec = codec
  }
}

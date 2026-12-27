import { cut, canEncode } from 'seamcut'
import { range, start } from './common.js'

start(([{ file, duration, copyOnly }]) => {
  const selection = range(duration)
  return { ...selection, copyOnly, make: onProgress => cut(file, [selection.times()], { onProgress, only: copyOnly ? 'copy' : undefined }) }
}, canEncode)

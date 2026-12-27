// What cutting needs to know about H.264 and HEVC.
import { CannotCut } from './errors.ts'
import * as avc from './h264.ts'
import * as hevc from './hevc.ts'
import { firstFree, join, numberAll, numberIn, numberLike, split } from './nal.ts'

/** What pictures from one encoder need to get into a track with those of others. */
export interface Origin {
  /** What a file with only these pictures keeps outside of them. */
  readonly own: AllowSharedBufferSource
  /** A picture in the form that fits the new file. */
  convert(data: Uint8Array): Uint8Array
  /**
   * Repeats the parameter sets in front of the first picture after a change of encoder. The file
   * lists them already, but players built on FFmpeg need them here to change the hardware decoder.
   */
  announce(data: Uint8Array): Uint8Array
}

/**
 * The parameter sets of a track together with those of another encoder. Every set gets its own number,
 * so that one track can hold the pictures of both.
 */
export interface ParameterSets extends Origin {
  /** What a file with the pictures of both keeps outside of them. */
  readonly record: Uint8Array
  readonly own: Uint8Array
}

/** What new pictures must have in common with the source. */
export interface Shape {
  readonly size: string
  readonly depth: number
  readonly level: number
}

export interface Codec {
  readonly name: 'avc' | 'hevc'
  readonly lengthSizeOf: (record: AllowSharedBufferSource) => number
  /** Says why the video cannot be cut, if so. */
  readonly read: (record: AllowSharedBufferSource) => Shape
  /** Whether decoding can start afresh at a picture. */
  readonly isStart: (nals: readonly Uint8Array[]) => boolean
  /** Prepares a picture where decoding can start afresh for following another one than in the source. */
  readonly restart: (data: Uint8Array, record: AllowSharedBufferSource) => Uint8Array
  /** What to ask encoders for, the best first. `speed` is in pixels per second. */
  readonly encoders: (shape: Shape, speed: number) => Partial<VideoEncoderConfig>[]
  /** `other` is the record of pictures that were made to look like those of `source`, or of another video that does. */
  readonly combine: (source: AllowSharedBufferSource, other: AllowSharedBufferSource, kind: 'made' | 'video') => ParameterSets
  /** For the pictures that a record belongs to already. */
  readonly origin: (record: AllowSharedBufferSource) => Origin
}

const PROFILES = ['6400', '42e0']
/** The levels of H.264 and HEVC with the pixels per second that they allow. */
const AVC_LEVELS = [[40, 62.9e6], [42, 133.7e6], [51, 251.6e6], [52, 530.8e6]] as const
const HEVC_LEVELS = [[120, 66.8e6], [123, 133.7e6], [150, 267.3e6], [153, 534.7e6]] as const
const levelFor = (levels: typeof AVC_LEVELS | typeof HEVC_LEVELS, speed: number): number =>
  (levels.find(([, most]) => speed <= most) ?? levels.at(-1)!)[0]

const AVC: Codec = {
  name: 'avc',
  lengthSizeOf: record => avc.parseConfig(record).lengthSize,
  read(record) {
    const [nal] = avc.parseConfig(record).sps
    if (!nal) throw new CannotCut('damaged', 'The video has no parameter set.')
    const { isProgressive, chroma, depth, level, width, height, crop } = avc.parseSps(nal)
    check(isProgressive, chroma === 1 && depth === 8, 'Only H.264 video with 8 bits per color and 4:2:0 is supported.')
    return { size: `${width}x${height}-${crop}`, depth, level }
  },
  isStart: avc.isIdr,
  restart: data => data,
  encoders: ({ level }, speed) => PROFILES.map(profile => ({
    codec: `avc1.${profile}${Math.max(level, levelFor(AVC_LEVELS, speed)).toString(16).padStart(2, '0')}`,
    avc: { format: 'avc' },
  })),
  combine(sourceRecord, otherRecord, kind) {
    const source = avc.parseConfig(sourceRecord)
    const other = avc.parseConfig(otherRecord)
    const [sourceSps, otherSps, otherPps] = [source.sps.map(avc.parseSps), other.sps.map(avc.parseSps), other.pps.map(avc.parsePps)]
    const spsIds = numberAll(otherSps, sourceSps, firstFree(32))
    const ppsIds = numberAll(otherPps, source.pps.map(avc.parsePps), numberLike)
    const sps = otherSps.map(one => {
      const id = numberIn(spsIds, one.id)
      return kind === 'made' ? avc.disguiseSps(one, id, sourceSps[0]!) : avc.renumberSps(one, id)
    })
    const pps = otherPps.map(one => avc.renumberPps(one, numberIn(ppsIds, one.id), numberIn(spsIds, one.spsId)))
    const { lengthSize } = source
    return {
      record: avc.writeConfig({ lengthSize, sps: [...source.sps, ...sps], pps: [...source.pps, ...pps] }),
      own: avc.writeConfig({ lengthSize, sps, pps }),
      convert: converter(kind, avc, other.lengthSize, lengthSize, ppsIds),
      announce: announcer(lengthSize, [...sps, ...pps]),
    }
  },
  origin(record) {
    const { lengthSize, sps, pps } = avc.parseConfig(record)
    return { own: record, convert: data => data, announce: announcer(lengthSize, [...sps, ...pps]) }
  },
}

const HEVC: Codec = {
  name: 'hevc',
  lengthSizeOf: record => hevc.parseConfig(record).lengthSize,
  read(record) {
    const [nal] = hevc.nalsOf(hevc.parseConfig(record), hevc.SPS)
    if (!nal) throw new CannotCut('damaged', 'The video has no parameter set.')
    const { isProgressive, chroma, depth, level, width, height } = hevc.parseSps(nal)
    check(isProgressive, chroma === 1 && (depth === 8 || depth === 10), 'Only HEVC video with 8 or 10 bits per color and 4:2:0 is supported.')
    return { size: `${width}x${height}`, depth, level }
  },
  isStart: hevc.isStart,
  restart(data, record) {
    const config = hevc.parseConfig(record)
    const nals = split(data, config.lengthSize)
    const broken = nals.map(hevc.breakLink)
    if (broken.every((nal, i) => nal === nals[i])) return data
    // FFmpeg only forgets the pictures from before when the parameter sets change, and mistakes one of
    // them for the new one if both have the same number. So the sets change, and change back.
    const [vps, sps, pps] = [hevc.VPS, hevc.SPS, hevc.PPS].map(type => hevc.nalsOf(config, type)) as [Uint8Array[], Uint8Array[], Uint8Array[]]
    return join([...vps, ...sps.map(hevc.withOtherLevel), ...sps, ...pps, ...broken], config.lengthSize)
  },
  encoders: ({ level, depth }, speed) => ['L', 'H'].map(tier => ({
    codec: `hvc1.${depth === 8 ? '1.6' : '2.4'}.${tier}${Math.max(level, levelFor(HEVC_LEVELS, speed))}.B0`,
    hevc: { format: 'hevc' },
  })),
  combine(sourceRecord, otherRecord, kind) {
    const source = hevc.parseConfig(sourceRecord)
    const other = hevc.parseConfig(otherRecord)
    const vpsOf = (config: hevc.Config) => hevc.nalsOf(config, hevc.VPS).map(nal => ({ id: hevc.vpsIdOf(nal), nal }))
    const spsOf = (config: hevc.Config) => hevc.nalsOf(config, hevc.SPS).map(hevc.parseSps)
    const ppsOf = (config: hevc.Config) => hevc.nalsOf(config, hevc.PPS).map(hevc.parsePps)
    const vpsIds = numberAll(vpsOf(other), vpsOf(source), firstFree(16))
    const spsIds = numberAll(spsOf(other), spsOf(source), firstFree(16))
    const ppsIds = numberAll(ppsOf(other), ppsOf(source), (id, isTaken) => numberLike(id, isTaken, 64))
    const [{ look }] = spsOf(source) as [hevc.Sps]
    const own = new Map([
      [hevc.VPS, vpsOf(other).map(({ id, nal }) => hevc.renumberVps(nal, numberIn(vpsIds, id)))],
      [hevc.SPS, spsOf(other).map(one => {
        const [id, vpsId] = [numberIn(spsIds, one.id), numberIn(vpsIds, hevc.vpsIdOf(one.bytes))]
        return kind === 'made' ? hevc.disguiseSps(one, id, vpsId, look) : hevc.renumberSps(one, id, vpsId)
      })],
      [hevc.PPS, ppsOf(other).map(one => hevc.renumberPps(one, numberIn(ppsIds, one.id), numberIn(spsIds, one.spsId)))],
    ])
    const types = [...new Set([...own.keys(), ...source.lists.map(({ type }) => type)])]
    const all = new Map(types.map(type => [type, [...hevc.nalsOf(source, type), ...(own.get(type) ?? [])]]))
    const { lengthSize } = source
    return {
      record: hevc.writeConfig(source, all),
      own: hevc.writeConfig(source, own),
      convert: converter(kind, hevc, other.lengthSize, lengthSize, ppsIds),
      announce: announcer(lengthSize, [...own.values()].flat()),
    }
  },
  origin(record) {
    const config = hevc.parseConfig(record)
    const sets = [hevc.VPS, hevc.SPS, hevc.PPS].flatMap(type => hevc.nalsOf(config, type))
    return { own: record, convert: data => data, announce: announcer(config.lengthSize, sets) }
  },
}

const CODECS: Record<string, Codec | undefined> = { avc: AVC, hevc: HEVC }

export function codecNamed(name: string | null): Codec {
  const codec = CODECS[name ?? '']
  if (codec) return codec
  throw new CannotCut('codec', `Only H.264 and HEVC video is supported. This one is ${name?.toUpperCase() ?? 'of an unknown kind'}.`, name)
}

function check(isProgressive: boolean, isRightFormat: boolean, message: string): void {
  if (!isProgressive) throw new CannotCut('interlaced', 'Interlaced video is not supported.')
  if (!isRightFormat) throw new CannotCut('format', message)
}

interface Slices {
  isSlice(nal: Uint8Array): boolean
  isParameterSet(nal: Uint8Array): boolean
  renumberSlice(nal: Uint8Array, numbers: ReadonlyMap<number, number>): Uint8Array
}

/** Of a new picture only the slices are kept, of one from another video all but the parameter sets. */
function converter(kind: 'made' | 'video', { isSlice, isParameterSet, renumberSlice }: Slices, from: number, to: number, ppsIds: ReadonlyMap<number, number>): Origin['convert'] {
  const isKept = (nal: Uint8Array) => (kind === 'made' ? isSlice(nal) : !isParameterSet(nal))
  return data => join(split(data, from).filter(isKept).map(nal => (isSlice(nal) ? renumberSlice(nal, ppsIds) : nal)), to)
}

const announcer = (lengthSize: number, sets: readonly Uint8Array[]): Origin['announce'] =>
  data => join([...sets, ...split(data, lengthSize)], lengthSize)

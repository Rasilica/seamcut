// Writes words over the pictures of a video.

/** Words from `from` until `to`, in seconds of the video that the clip is from. */
export interface Subtitle {
  readonly from: number
  readonly to: number
  /** Lines break where it says so, and where they would become too wide. */
  readonly text: string
}

/** Words that are drawn into the pictures. */
export interface Caption extends Subtitle {
  /** At the bottom if it is missing. */
  readonly place?: (typeof PLACES)[number] | undefined
  /** Small if it is missing, as for what is said. */
  readonly size?: keyof typeof SIZES | undefined
  readonly font?: 'sans' | 'serif' | 'mono'
  /** Six hexadecimal digits preceded by #. */
  readonly color?: string
  readonly backdrop?: 'outline' | 'box' | 'plain'
  readonly animation?: 'none' | 'fade' | 'rise'
}

export const PLACES = ['top', 'middle', 'bottom'] as const
/** How high a letter is and how far lines stay away from the edges, in relation to the shorter side of the picture. */
export const SIZES = { small: 0.055, medium: 0.085, large: 0.14 }
const MARGIN = 0.06
/** In relation to the width of the picture. */
const WIDEST = 0.9
/** In relation to the size of the letters. */
const LINE_HEIGHT = 1.25
const BASELINE = 0.98
const OUTLINE = 0.16
const FONT = '"Avenir Next", "Segoe UI Variable", "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif'
const WEIGHT = 700
/** As for pictures. */
const TOLERANCE = 0.0005

export function checkStyle({ size, place, font, color, backdrop, animation }: Caption): void {
  if (size !== undefined && !Object.hasOwn(SIZES, size)
    || place !== undefined && !PLACES.includes(place)
    || font !== undefined && !['sans', 'serif', 'mono'].includes(font)
    || color !== undefined && (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))
    || backdrop !== undefined && !['outline', 'box', 'plain'].includes(backdrop)
    || animation !== undefined && !['none', 'fade', 'rise'].includes(animation)) {
    throw new RangeError('Invalid caption style')
  }
}

type Visible = Caption & { readonly progress?: number }

export function seenAt<C extends Caption>(captions: readonly C[], time: number): (C & Visible)[] {
  return captions.filter(({ from, to }) => time >= from - TOLERANCE && time < to - TOLERANCE).map(caption => {
    const { from, to, animation } = caption
    if (!animation || animation === 'none') return caption
    const length = Math.min(0.3, (to - from) / 2)
    return { ...caption, progress: Math.max(0, Math.min(1, (time - from) / length, (to - time) / length)) }
  })
}

const lettersOf = (word: string): string[] => Array.from(new Intl.Segmenter().segment(word), ({ segment }) => segment)

/** Breaks a text into lines, between words if it can be. */
export function linesOf(text: string, widest: number, widthOf: (line: string) => number): string[] {
  return text.split('\n').flatMap(line => {
    const words = line.trim().split(/\s+/)
    const pieces = words.flatMap(word => (widthOf(word) <= widest ? [word] : lettersOf(word)).map((piece, i) => ({ piece, gap: i ? '' : ' ' })))
    return pieces.reduce<string[]>((lines, { piece, gap }) => {
      const longer = lines.length ? lines.at(-1) + gap + piece : piece
      return lines.length && widthOf(longer) > widest ? [...lines, piece] : [...lines.slice(0, -1), longer]
    }, [])
  })
}

/** Draws into a picture of the given size, of which the upper left corner is where the pen is. */
export function drawCaptions(
  pen: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, width: number, height: number, captions: readonly Visible[], level = 1,
): void {
  // Safari never shows words again that it has once drawn at a level of 0.
  if (!captions.length || !level) return
  const short = Math.min(width, height)
  const useSize = (size: number, font: Caption['font']) => {
    pen.font = `${WEIGHT} ${size}px ${font === 'serif' ? 'serif' : font === 'mono' ? 'monospace' : FONT}`
  }
  pen.save()
  Object.assign(pen, { globalAlpha: level, textAlign: 'center', lineJoin: 'round', strokeStyle: '#000', fillStyle: '#fff' })
  for (const place of PLACES) {
    const lines = captions.filter(caption => (caption.place ?? 'bottom') === place).flatMap(caption => {
      const size = SIZES[caption.size ?? 'small'] * short
      useSize(size, caption.font)
      return linesOf(caption.text, WIDEST * width, line => pen.measureText(line).width).map(line => ({ line, size, caption }))
    })
    const room = height - 2 * MARGIN * short - lines.reduce((sum, { size }) => sum + size * LINE_HEIGHT, 0)
    let y = MARGIN * short + (place === 'top' ? 0 : place === 'middle' ? room / 2 : room)
    for (const { line, size, caption } of lines) {
      const { font, color = '#ffffff', backdrop = 'outline', progress = 1 } = caption
      const top = y + (caption.animation === 'rise' ? size * 0.65 * (1 - progress) : 0)
      y += size * LINE_HEIGHT
      if (!progress) continue
      useSize(size, font)
      pen.globalAlpha = level * progress
      const baseline = top + size * BASELINE
      if (backdrop === 'box') {
        const span = pen.measureText(line).width + size * 0.5
        pen.fillStyle = 'rgba(0,0,0,0.72)'
        pen.fillRect((width - span) / 2, top, span, size * LINE_HEIGHT)
      } else if (backdrop === 'outline') {
        pen.lineWidth = size * OUTLINE
        pen.strokeText(line, width / 2, baseline)
      }
      pen.fillStyle = color
      pen.fillText(line, width / 2, baseline)
    }
  }
  pen.restore()
}

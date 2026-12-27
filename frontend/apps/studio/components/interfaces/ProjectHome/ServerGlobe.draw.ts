import {
  isInView,
  seenFrom,
  viewAxes,
  type Direction,
  type GlobeRotation,
} from './ServerGlobe.utils'

/**
 * Draws the globe: a pale ball with a soft edge, the land as small dots, and a raised
 * line between servers that are joined. It uses the plain 2D canvas, so it looks the same
 * in every browser, needs no graphics card and no library, and asks nothing of the network.
 */

export interface GlobePalette {
  /** The ball, in the middle and at its edge. */
  ball: string
  ballEdge: string
  /** Light around the ball: a thin line on the edge and the glow outside it. */
  rim: string
  glow: string
  glowEnd: string
  dot: string
  line: string
}

// The canvas cannot read Tailwind tokens, so the two themes are spelled out here.
// Black, white and greys only.
export const GLOBE_PALETTES: Record<'dark' | 'light', GlobePalette> = {
  dark: {
    ball: '#0b0b0b',
    ballEdge: '#2b2b2b',
    rim: 'rgba(255, 255, 255, 0.20)',
    glow: 'rgba(255, 255, 255, 0.17)',
    glowEnd: 'rgba(255, 255, 255, 0)',
    dot: '#e6e6e6',
    line: '#ffffff',
  },
  light: {
    ball: '#ffffff',
    ballEdge: '#e4e4e4',
    rim: 'rgba(0, 0, 0, 0.09)',
    glow: 'rgba(0, 0, 0, 0.10)',
    glowEnd: 'rgba(0, 0, 0, 0)',
    dot: '#2e2e2e',
    line: '#111111',
  },
}

export interface GlobeFrame {
  /** Size of the canvas in CSS pixels, and how many device pixels each one is. */
  width: number
  height: number
  ratio: number
  /** Radius of the globe in CSS pixels, zoom included. */
  radius: number
}

/** How far the glow reaches past the ball, in CSS pixels. The ball leaves this much room for it. */
const GLOW_WIDTH = 18

export function globeRadius(width: number, height: number): number {
  return Math.max(40, Math.min(width, height) / 2 - GLOW_WIDTH)
}

/** Fits the canvas to its box, clears it, and sets it to be drawn on in CSS pixels. */
export function prepareCanvas(
  canvas: HTMLCanvasElement,
  { width, height, ratio }: GlobeFrame
): CanvasRenderingContext2D | null {
  const context = canvas.getContext('2d')
  if (!context) return null
  const pixelWidth = Math.round(width * ratio)
  const pixelHeight = Math.round(height * ratio)
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth
    canvas.height = pixelHeight
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width, height)
  return context
}

/** The ball without its land. It does not turn, so it is only drawn again when its size changes. */
export function drawBall(
  context: CanvasRenderingContext2D,
  { width, height, radius }: GlobeFrame,
  palette: GlobePalette
) {
  const cx = width / 2
  const cy = height / 2
  const circle = (r: number) => {
    context.beginPath()
    context.arc(cx, cy, r, 0, Math.PI * 2)
  }

  const reach = radius + GLOW_WIDTH
  const glow = context.createRadialGradient(cx, cy, radius * 0.98, cx, cy, reach)
  glow.addColorStop(0, palette.glow)
  glow.addColorStop(1, palette.glowEnd)
  context.fillStyle = glow
  circle(reach)
  context.fill()

  // Lit a little from the upper left, so it reads as a ball and not as a disc.
  const ball = context.createRadialGradient(
    cx - radius * 0.1,
    cy - radius * 0.12,
    radius * 0.5,
    cx,
    cy,
    radius
  )
  ball.addColorStop(0, palette.ball)
  ball.addColorStop(1, palette.ballEdge)
  context.fillStyle = ball
  circle(radius)
  context.fill()

  context.strokeStyle = palette.rim
  context.lineWidth = 1
  circle(radius - 0.5)
  context.stroke()
}

const SHADES = 12

export interface DotSheet {
  image: CanvasImageSource
  /** Side of one cell, in device pixels. */
  cell: number
  key: string
}

/** Radius of a dot in the middle of the globe, in CSS pixels. */
export function dotRadius(radius: number, points: number): number {
  const apart = Math.sqrt((4 * Math.PI * radius * radius) / points)
  return Math.max(0.55, Math.min(2.6, apart * 0.25))
}

/**
 * One small picture of a dot for each step from the edge of the globe to its middle,
 * smaller and fainter towards the edge. Stamping these is far lighter on a phone than
 * drawing thousands of circles a frame.
 */
export function createDotSheet(
  createCanvas: () => HTMLCanvasElement,
  { radius, ratio, colour }: { radius: number; ratio: number; colour: string },
  previous?: DotSheet | null
): DotSheet | null {
  const size = Math.round(radius * ratio * 10) / 10
  const key = `${size}|${colour}`
  if (previous?.key === key) return previous
  const cell = Math.ceil(size * 2) + 2
  const canvas = createCanvas()
  canvas.width = cell * SHADES
  canvas.height = cell
  const context = canvas.getContext('2d')
  if (!context) return null
  context.fillStyle = colour
  for (let shade = 0; shade < SHADES; shade++) {
    const front = (shade + 0.5) / SHADES
    context.globalAlpha = 0.16 + 0.74 * Math.sqrt(front)
    context.beginPath()
    context.arc(cell * (shade + 0.5), cell / 2, size * (0.62 + 0.38 * front), 0, Math.PI * 2)
    context.fill()
  }
  return { image: canvas, cell, key }
}

/** Stamps every dot on the near side of the globe. Returns how many that were. */
export function drawDots(
  context: CanvasRenderingContext2D,
  { width, height, ratio, radius }: GlobeFrame,
  rotation: GlobeRotation,
  dots: Float32Array,
  sheet: DotSheet
): number {
  // Written out instead of calling seenFrom(): this runs for thousands of dots a frame.
  const [right, up, front] = viewAxes(rotation)
  const cx = width / 2
  const cy = height / 2
  const side = sheet.cell / ratio
  let drawn = 0
  for (let i = 0; i < dots.length; i += 3) {
    const dx = dots[i]
    const dy = dots[i + 1]
    const dz = dots[i + 2]
    const z = front[0] * dx + front[1] * dy + front[2] * dz
    if (z <= 0.02) continue
    const x = right[0] * dx + right[1] * dy + right[2] * dz
    const y = up[0] * dx + up[1] * dy + up[2] * dz
    const left = cx + x * radius - side / 2
    const top = cy - y * radius - side / 2
    // Zoomed in, much of the globe is outside the picture.
    if (left < -side || top < -side || left > width || top > height) continue
    const shade = Math.min(SHADES - 1, Math.floor(z * SHADES))
    context.drawImage(
      sheet.image,
      shade * sheet.cell,
      0,
      sheet.cell,
      sheet.cell,
      left,
      top,
      side,
      side
    )
    drawn++
  }
  return drawn
}

/** Draws the lines between joined servers, leaving out what is behind the ball. */
export function drawLines(
  context: CanvasRenderingContext2D,
  { width, height, radius }: GlobeFrame,
  rotation: GlobeRotation,
  lines: Direction[][],
  colour: string
) {
  if (lines.length === 0) return
  const axes = viewAxes(rotation)
  const cx = width / 2
  const cy = height / 2
  context.strokeStyle = colour
  context.lineWidth = 1.5
  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.beginPath()
  lines.forEach((line) => {
    let joined = false
    line.forEach((point) => {
      const seen = seenFrom(axes, point)
      if (!isInView(seen)) {
        joined = false
        return
      }
      const px = cx + seen[0] * radius
      const py = cy - seen[1] * radius
      if (joined) context.lineTo(px, py)
      else context.moveTo(px, py)
      joined = true
    })
  })
  context.stroke()
}

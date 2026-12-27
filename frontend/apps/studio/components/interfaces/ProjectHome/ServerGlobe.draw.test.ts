import { describe, expect, it, vi } from 'vitest'

import {
  createDotSheet,
  dotRadius,
  drawBall,
  drawDots,
  drawLines,
  GLOBE_PALETTES,
  globeRadius,
  prepareCanvas,
  type GlobeFrame,
} from './ServerGlobe.draw'
import {
  decodeLand,
  dotsForRadius,
  landDots,
  lineBetween,
  rotationFacing,
  type WorldTopology,
} from './ServerGlobe.utils'
import MapData from '../Settings/Infrastructure/InfrastructureConfiguration/MapData.json'

/** A canvas that writes down what is drawn on it: jsdom has none of its own. */
function recordingCanvas() {
  const gradient = { addColorStop: vi.fn() }
  const context = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    createRadialGradient: vi.fn(() => gradient),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    drawImage: vi.fn(),
  }
  const canvas = { width: 0, height: 0, getContext: () => context }
  return {
    canvas: canvas as unknown as HTMLCanvasElement,
    context: context as unknown as CanvasRenderingContext2D,
    calls: context,
    gradient,
  }
}

const frameFor = (width: number, height: number, ratio = 2, zoom = 1): GlobeFrame => ({
  width,
  height,
  ratio,
  radius: globeRadius(width, height) * zoom,
})

const PHONE = frameFor(330, 290)
const DESKTOP = frameFor(560, 380)

describe('the colours', () => {
  it('are black, white and greys only, in both themes', () => {
    Object.values(GLOBE_PALETTES).forEach((palette) =>
      Object.values(palette).forEach((colour) => {
        const parts = colour.startsWith('#')
          ? (colour.slice(1).match(/../g) ?? [])
          : (colour.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3)
        expect(parts).toHaveLength(3)
        expect(new Set(parts).size).toBe(1)
      })
    )
  })
})

describe('the ball', () => {
  it('fits its canvas with its glow, on a phone and on a desktop', () => {
    ;[PHONE, DESKTOP].forEach((frame) => {
      const { context, calls } = recordingCanvas()
      drawBall(context, frame, GLOBE_PALETTES.dark)
      const widest = Math.max(...calls.arc.mock.calls.map((call) => call[2]))
      expect(widest).toBeGreaterThan(frame.radius)
      expect(widest).toBeLessThanOrEqual(Math.min(frame.width, frame.height) / 2)
    })
  })

  it('sizes the canvas for the screen and clears it before drawing', () => {
    const { canvas, calls } = recordingCanvas()
    expect(prepareCanvas(canvas, PHONE)).not.toBeNull()
    expect([canvas.width, canvas.height]).toEqual([660, 580])
    expect(calls.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0)
    expect(calls.clearRect).toHaveBeenCalledWith(0, 0, 330, 290)
  })

  it('gives up quietly when the browser has no canvas', () => {
    const canvas = { getContext: () => null } as unknown as HTMLCanvasElement
    expect(prepareCanvas(canvas, PHONE)).toBeNull()
    expect(createDotSheet(() => canvas, { radius: 1, ratio: 2, colour: '#ffffff' })).toBeNull()
  })
})

describe('the dots', () => {
  const land = decodeLand(MapData as unknown as WorldTopology)
  const sheetFor = (frame: GlobeFrame, points: number) =>
    createDotSheet(() => recordingCanvas().canvas, {
      radius: dotRadius(frame.radius, points),
      ratio: frame.ratio,
      colour: '#ffffff',
    })!

  it('draws only the near side, inside the ball', () => {
    const points = dotsForRadius(DESKTOP.radius)
    const dots = landDots(land, points)
    const sheet = sheetFor(DESKTOP, points)
    const { context, calls } = recordingCanvas()
    const drawn = drawDots(context, DESKTOP, rotationFacing([90.4, 23.8]), dots, sheet)
    expect(drawn).toBeGreaterThan(1000)
    expect(drawn).toBeLessThan(dots.length / 3)
    expect(calls.drawImage).toHaveBeenCalledTimes(drawn)
    calls.drawImage.mock.calls.forEach((call) => {
      const [, from, , cell, , left, top, side] = call
      expect(from).toBeGreaterThanOrEqual(0)
      expect(from + cell).toBeLessThanOrEqual((sheet.image as HTMLCanvasElement).width)
      const x = left + side / 2 - DESKTOP.width / 2
      const y = top + side / 2 - DESKTOP.height / 2
      expect(Math.hypot(x, y)).toBeLessThanOrEqual(DESKTOP.radius + 0.001)
    })
  })

  it('draws fewer dots on a phone, and none outside the picture when zoomed in', () => {
    const facing = rotationFacing([8.68, 50.11])
    const count = (frame: GlobeFrame, resting: GlobeFrame) => {
      const points = dotsForRadius(resting.radius)
      const { context } = recordingCanvas()
      return drawDots(context, frame, facing, landDots(land, points), sheetFor(frame, points))
    }
    const phone = count(PHONE, PHONE)
    expect(phone).toBeLessThan(count(DESKTOP, DESKTOP))
    expect(count(frameFor(330, 290, 2, 3), PHONE)).toBeLessThan(phone / 2)
  })

  it('keeps its picture of a dot until the size or colour changes', () => {
    const create = vi.fn(() => recordingCanvas().canvas)
    const first = createDotSheet(create, {
      radius: 1.2,
      ratio: 2,
      colour: '#ffffff',
    })
    const again = createDotSheet(create, { radius: 1.2, ratio: 2, colour: '#ffffff' }, first)
    expect(again).toBe(first)
    expect(createDotSheet(create, { radius: 1.2, ratio: 2, colour: '#000000' }, first)).not.toBe(
      first
    )
    expect(create).toHaveBeenCalledTimes(2)
  })
})

describe('the lines', () => {
  it('draws nothing when no servers are joined', () => {
    const { context, calls } = recordingCanvas()
    drawLines(context, DESKTOP, [0, 0], [], '#ffffff')
    expect(calls.stroke).not.toHaveBeenCalled()
  })

  it('draws a whole line in view, and stops where it goes behind the ball', () => {
    const line = lineBetween([-10, 10], [20, -5])
    const front = recordingCanvas()
    drawLines(front.context, DESKTOP, [0, 0], [line], '#ffffff')
    expect(front.calls.moveTo).toHaveBeenCalledTimes(1)
    expect(front.calls.lineTo).toHaveBeenCalledTimes(line.length - 1)

    const behind = recordingCanvas()
    drawLines(behind.context, DESKTOP, [180, 0], [line], '#ffffff')
    expect(behind.calls.lineTo).not.toHaveBeenCalled()
  })
})

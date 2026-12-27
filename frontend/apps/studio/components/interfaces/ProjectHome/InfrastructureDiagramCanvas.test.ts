import { describe, expect, it } from 'vitest'

import { clampToCanvas } from './InfrastructureDiagramCanvas'

describe('clampToCanvas', () => {
  const canvas = { width: 640, height: 300 }

  it('leaves a card alone while it is inside the canvas', () => {
    expect(clampToCanvas({ x: 40, y: -20 }, canvas)).toEqual({ x: 40, y: -20 })
  })

  it('stops a card at the edge, on every side', () => {
    const far = clampToCanvas({ x: 5000, y: 5000 }, canvas)
    const back = clampToCanvas({ x: -5000, y: -5000 }, canvas)
    expect(far.x).toBeGreaterThan(0)
    expect(far.x).toBeLessThan(canvas.width / 2)
    expect(far.y).toBeGreaterThan(0)
    expect(far.y).toBeLessThan(canvas.height / 2)
    expect(back).toEqual({ x: -far.x, y: -far.y })
  })

  it('keeps the card centred when the canvas is smaller than the card', () => {
    expect(clampToCanvas({ x: 80, y: 80 }, { width: 300, height: 120 })).toEqual({ x: 0, y: 0 })
  })
})

import { describe, expect, it } from 'vitest'

import { cardSizeFor, clampToCanvas } from './InfrastructureDiagramCanvas'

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

describe('cardSizeFor', () => {
  it('keeps the full card on a wide canvas', () => {
    expect(cardSizeFor(700)).toEqual({ width: 330, height: 156, compact: false })
  })

  it('draws a smaller card on a phone, with room on both sides to drag it', () => {
    const card = cardSizeFor(326)
    expect(card.compact).toBe(true)
    expect(card.width).toBeLessThanOrEqual(326 - 72)
    const reach = clampToCanvas({ x: 500, y: 0 }, { width: 326, height: 280 }, card)
    expect(reach.x).toBeGreaterThanOrEqual(26)
  })

  it('never asks for a card wider than a very narrow canvas can hold', () => {
    expect(cardSizeFor(260).width).toBe(188)
  })
})

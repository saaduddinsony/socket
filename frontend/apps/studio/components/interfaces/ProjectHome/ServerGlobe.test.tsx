import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ServerGlobe, type GlobeServer } from './ServerGlobe'

const { theme } = vi.hoisted(() => ({ theme: { current: 'dark' } }))
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: theme.current }) }))

const DHAKA: GlobeServer = { id: 'main', name: 'Dhaka', coordinates: [90.4, 23.8] }
const SINGAPORE: GlobeServer = { id: 'b', name: 'Singapore', coordinates: [103.8, 1.35] }

let frames: FrameRequestCallback[] = []
let now = 0
let reducedMotion = false
const dotsDrawn = vi.fn()
const strokes = vi.fn()

/** Runs the globe's own drawing loop by hand, one frame every 16 ms. Returns frames asked for. */
const play = (ms: number) => {
  let ran = 0
  act(() => {
    for (const end = now + ms; now < end; ) {
      now += 16
      const due = frames
      frames = []
      ran += due.length
      due.forEach((frame) => frame(now))
    }
  })
  return ran
}

/** What is laid over the globe under this name. The bar at the bottom shows the name as well. */
const pinOf = (name: string) =>
  screen
    .getAllByText(name)
    .map((element) => element.parentElement as HTMLElement)
    .find((element) => element.className.includes('pointer-events-none')) as HTMLElement
const xOf = (element: HTMLElement) =>
  Number(/translate3d\((-?[\d.]+)px/.exec(element.style.transform)?.[1])
const globe = () => screen.getByRole('application')

beforeEach(() => {
  frames = []
  now = 1000
  reducedMotion = false
  theme.current = 'dark'
  dotsDrawn.mockClear()
  strokes.mockClear()
  const context = new Proxy(
    {
      drawImage: dotsDrawn,
      stroke: strokes,
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
    },
    { get: (target, key) => Reflect.get(target, key) ?? vi.fn(), set: () => true }
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(330)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(290)
  HTMLCanvasElement.prototype.setPointerCapture = vi.fn()
  HTMLCanvasElement.prototype.releasePointerCapture = vi.fn()
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = []
  })
  vi.stubGlobal('matchMedia', () => ({
    matches: reducedMotion,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  vi.stubGlobal('IntersectionObserver', undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ServerGlobe', () => {
  it('turns to the server, then swings slowly around it and keeps it in view', () => {
    render(<ServerGlobe servers={[DHAKA]} />)
    play(2000)
    const pin = pinOf('Dhaka')
    expect(xOf(pin)).toBeCloseTo(165, -1)
    expect(dotsDrawn).toHaveBeenCalled()
    const seen = new Set<number>()
    for (let i = 0; i < 30; i++) {
      play(2000)
      expect(pin.style.opacity).toBe('1')
      seen.add(Math.round(xOf(pin)))
    }
    expect(Math.max(...seen) - Math.min(...seen)).toBeGreaterThan(60)
  })

  it('stays where it is left once someone turns it, until it is sent back', () => {
    render(<ServerGlobe servers={[DHAKA]} />)
    play(4000)
    fireEvent.keyDown(globe(), { key: 'ArrowRight' })
    play(4000)
    const pin = pinOf('Dhaka')
    const left = xOf(pin)
    expect(play(3000)).toBe(0)
    expect(xOf(pin)).toBe(left)

    fireEvent.click(screen.getByRole('button', { name: 'Turn back to the server' }))
    play(4000)
    expect(xOf(pin)).not.toBe(left)
    expect(play(1000)).toBeGreaterThan(0)
  })

  it('stops on Space', () => {
    render(<ServerGlobe servers={[DHAKA]} />)
    play(8000)
    fireEvent.keyDown(globe(), { key: ' ' })
    play(100)
    expect(play(1000)).toBe(0)
  })

  it('does not move by itself when the device asks for less motion', () => {
    reducedMotion = true
    render(<ServerGlobe servers={[DHAKA]} />)
    play(100)
    expect(xOf(pinOf('Dhaka'))).toBeCloseTo(165)
    expect(play(2000)).toBe(0)
  })

  it('rests while another view covers it', () => {
    const { rerender } = render(<ServerGlobe servers={[DHAKA]} active={false} />)
    play(5000)
    expect(play(1000)).toBe(0)
    rerender(<ServerGlobe servers={[DHAKA]} active />)
    expect(play(1000)).toBeGreaterThan(0)
  })

  it('stands still while a place is being chosen, and can be cancelled', () => {
    render(<ServerGlobe servers={[DHAKA]} onSaveLocation={vi.fn()} />)
    play(5000)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    play(100)
    expect(play(1000)).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(play(1000)).toBeGreaterThan(0)
  })

  it('turns all the way round when no place is known, with no pin', () => {
    render(<ServerGlobe servers={[{ id: 'main', name: '', coordinates: null }]} />)
    expect(screen.getByText('Location unknown')).toBeInTheDocument()
    expect(play(1000)).toBeGreaterThan(0)
  })

  it('draws a line only between servers that are joined, with the measured delay', () => {
    const { rerender } = render(<ServerGlobe servers={[DHAKA, SINGAPORE]} />)
    play(4000)
    // The ball's own edge is the only stroke.
    expect(strokes).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/ ms$/)).toBeNull()

    strokes.mockClear()
    rerender(<ServerGlobe servers={[DHAKA, { ...SINGAPORE, joinedTo: 'main', delayMs: 41.6 }]} />)
    play(200)
    expect(strokes).toHaveBeenCalled()
    expect(pinOf('42 ms').style.opacity).toBe('1')
  })

  it('ignores a join to a server that has no place or does not exist', () => {
    render(
      <ServerGlobe
        servers={[
          DHAKA,
          { ...SINGAPORE, joinedTo: 'gone', delayMs: 5 },
          { id: 'c', name: 'Itself', coordinates: [0, 0], joinedTo: 'c', delayMs: 5 },
        ]}
      />
    )
    play(500)
    expect(strokes).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/ ms$/)).toBeNull()
  })

  it('draws again in the other theme without turning back to the start', () => {
    const { rerender } = render(<ServerGlobe servers={[DHAKA]} />)
    play(4000)
    fireEvent.keyDown(globe(), { key: 'ArrowRight' })
    play(4000)
    const left = xOf(pinOf('Dhaka'))
    strokes.mockClear()
    theme.current = 'light'
    rerender(<ServerGlobe servers={[{ ...DHAKA }]} />)
    play(200)
    expect(strokes).toHaveBeenCalledTimes(1)
    expect(xOf(pinOf('Dhaka'))).toBeCloseTo(left)
  })
})

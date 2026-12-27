import {
  geoGraticule10,
  geoOrthographic,
  geoPath,
  type GeoPath,
  type GeoPermissibleObjects,
} from 'd3-geo'
import { LocateFixed, MapPin, Minus, Plus, RotateCcw } from 'lucide-react'
import { useTheme } from 'next-themes'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { Button, cn } from 'ui'

import { createEarthRenderer, EARTH_TEXTURE_PATH, type EarthRenderer } from './ServerGlobe.earth'
import { nearestPlace, searchPlaces } from './ServerGlobe.places'
import MapData from '../Settings/Infrastructure/InfrastructureConfiguration/MapData.json'
import {
  clampZoom,
  decodeLand,
  isFacingViewer,
  rotateByDrag,
  rotationFacing,
  turnTowards,
  wrapTurn,
  type GlobeRotation,
  type LandGeometry,
  type LonLat,
  type WorldTopology,
} from './ServerGlobe.utils'

/** A server that really exists and reports to this Studio. Nothing else is drawn. */
export interface GlobeServer {
  id: string
  name: string
  /** [longitude, latitude], or null when the operator has not said where it is. */
  coordinates: LonLat | null
}

interface ServerGlobeProps {
  servers: GlobeServer[]
  /** False while another view covers the globe, so it stops turning unseen. */
  active?: boolean
  /** Saves where this server is. Without it the globe only shows places. */
  onSaveLocation?: (place: PlaceInput) => Promise<void>
  /** Forgets the place set here. Pass it only when the place was set in the dashboard. */
  onRemoveLocation?: () => Promise<void>
  /**
   * How the first server's place is known. 'detected': the hosting company reported it.
   * 'approximate': worked out from the server's address, so only the country is right.
   */
  placeSource?: 'detected' | 'approximate'
  /** What a found place was found from, shown as a hint. */
  placeFoundVia?: string
}

export interface PlaceInput {
  name: string
  latitude: number
  longitude: number
}

interface Palette {
  oceanLit: string
  oceanShade: string
  land: string
  coast: string
  grid: string
  rim: string
  glow: string
  highlight: string
  shadow: string
  /** Air around the photographed Earth: red, green, blue and strength, each 0..1. */
  air: [number, number, number, number]
  /** Greys of the photographed Earth: water, the darkest land, the brightest land. */
  tone: [number, number, number]
}

// The canvas cannot read Tailwind tokens, so the two themes are spelled out here.
const PALETTES: Record<'dark' | 'light', Palette> = {
  dark: {
    oceanLit: '#242424',
    oceanShade: '#070707',
    land: '#7a7a7a',
    coast: 'rgba(0, 0, 0, 0.45)',
    grid: 'rgba(255, 255, 255, 0.07)',
    rim: 'rgba(255, 255, 255, 0.22)',
    glow: 'rgba(255, 255, 255, 0.13)',
    highlight: 'rgba(255, 255, 255, 0.10)',
    shadow: 'rgba(0, 0, 0, 0.62)',
    air: [0.75, 0.75, 0.75, 0.3],
    tone: [0.09, 0.3, 0.92],
  },
  light: {
    oceanLit: '#ffffff',
    oceanShade: '#dcdcdc',
    land: '#1f1f1f',
    coast: 'rgba(255, 255, 255, 0.30)',
    grid: 'rgba(0, 0, 0, 0.08)',
    rim: 'rgba(0, 0, 0, 0.24)',
    glow: 'rgba(0, 0, 0, 0.10)',
    highlight: 'rgba(255, 255, 255, 0.16)',
    shadow: 'rgba(0, 0, 0, 0.26)',
    air: [0.55, 0.55, 0.55, 0.3],
    tone: [0.97, 0.16, 0.6],
  },
}

const START_ROTATION: GlobeRotation = [-20, -18]
const IDLE_SPIN_DEGREES_PER_MS = 0.004
const KEY_STEP_DEGREES = 12

interface GlobeState {
  rotation: GlobeRotation
  zoom: number
  targetZoom: number
  /** Where the globe is easing to, if anywhere. */
  target: GlobeRotation | null
  /** Degrees per millisecond left over from a flick. */
  velocity: [number, number]
  spinning: boolean
  /** Once someone has turned the globe themselves it stays where they left it. */
  touched: boolean
  drag: {
    pointerId: number
    x: number
    y: number
    time: number
    startX: number
    startY: number
  } | null
  /** Fingers on the globe, to tell a turn (one) from a pinch (two). */
  pointers: Map<number, { x: number; y: number }>
  pinch: { distance: number; zoom: number } | null
  width: number
  height: number
  frame: number
  lastTime: number
}

export function ServerGlobe({
  servers,
  active = true,
  onSaveLocation,
  onRemoveLocation,
  placeSource,
  placeFoundVia,
}: ServerGlobeProps) {
  const foundHint =
    placeSource === 'detected'
      ? `Reported by the hosting company${placeFoundVia ? ` (${placeFoundVia})` : ''}. Change it if it is wrong.`
      : placeSource === 'approximate'
        ? 'Worked out from the address of this server, so only the country is certain. Set the city to be exact.'
        : undefined
  const { resolvedTheme } = useTheme()
  const palette = PALETTES[resolvedTheme?.includes('dark') ? 'dark' : 'light']

  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const earthCanvasRef = useRef<HTMLCanvasElement>(null)
  const earthRef = useRef<EarthRenderer | null>(null)
  const pinRefs = useRef(new Map<string, HTMLDivElement>())
  const reducedMotionRef = useRef(false)
  const stateRef = useRef<GlobeState>({
    rotation: START_ROTATION,
    zoom: 1,
    targetZoom: 1,
    target: null,
    velocity: [0, 0],
    spinning: false,
    touched: false,
    drag: null,
    pointers: new Map(),
    pinch: null,
    width: 0,
    height: 0,
    frame: 0,
    lastTime: 0,
  })

  const [isDragging, setIsDragging] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [draftPoint, setDraftPoint] = useState<LonLat | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // The photographed Earth when the browser can draw it, the drawn globe when it cannot.
  const [earthReady, setEarthReady] = useState(false)

  const land = useMemo(() => decodeLand(MapData as unknown as WorldTopology), [])
  const graticule = useMemo(() => geoGraticule10(), [])

  const placed = useMemo(
    () => servers.filter((server): server is GlobeServer & { coordinates: LonLat } => !!server.coordinates),
    [servers]
  )
  const home = placed[0]?.coordinates
  const homeLongitude = home?.[0]
  const homeLatitude = home?.[1]
  const named = servers.find((server) => server.name.trim() !== '')

  // While a place is being chosen, the globe shows the choice and not the saved place.
  const shown = useMemo(() => {
    if (!editing) return placed
    if (!draftPoint) return []
    return [{ id: 'draft', name: draftName.trim() || 'New location', coordinates: draftPoint }]
  }, [draftName, draftPoint, editing, placed])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const state = stateRef.current
    if (!canvas || state.width === 0 || state.height === 0) return
    const context = canvas.getContext('2d')
    if (!context) return

    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const { width, height } = state
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    context.clearRect(0, 0, width, height)

    const cx = width / 2
    const cy = height / 2
    const radius = globeRadius(width, height) * state.zoom
    const projection = geoOrthographic()
      .translate([cx, cy])
      .scale(radius)
      .rotate(state.rotation)
      .clipAngle(90)
    const earth = earthReady ? earthRef.current : null
    if (earth) {
      earth.render({ width, height, ratio, radius, rotation: state.rotation, glow: palette.air, tone: palette.tone })
    } else {
      drawGlobe(context, geoPath(projection, context), { cx, cy, radius, palette, land, graticule })
    }
    // Pins are ordinary elements laid over the canvas, moved here with the globe.
    shown.forEach((server) => {
      const pin = pinRefs.current.get(server.id)
      if (!pin) return
      const point = projection(server.coordinates)
      const visible = !!point && isFacingViewer(state.rotation, server.coordinates)
      pin.style.opacity = visible ? '1' : '0'
      if (point) pin.style.transform = `translate3d(${point[0]}px, ${point[1]}px, 0)`
    })
  }, [earthReady, graticule, land, palette, shown])

  const step = useCallback(
    (time: number) => {
      const state = stateRef.current
      const elapsed = Math.min(time - (state.lastTime || time), 50)
      state.lastTime = time
      let moving = false

      if (state.drag) {
        moving = true
      } else if (state.target) {
        state.rotation = turnTowards(state.rotation, state.target, 1 - Math.exp(-elapsed / 240))
        const left =
          Math.abs(wrapTurn(state.target[0] - state.rotation[0])) +
          Math.abs(state.target[1] - state.rotation[1])
        if (left < 0.05) {
          state.rotation = state.target
          state.target = null
        } else {
          moving = true
        }
      } else if (Math.abs(state.velocity[0]) + Math.abs(state.velocity[1]) > 0.002) {
        state.rotation = rotateByDrag(
          state.rotation,
          state.velocity[0] * elapsed,
          state.velocity[1] * elapsed,
          180 / Math.PI
        )
        const friction = Math.exp(-elapsed / 380)
        state.velocity = [state.velocity[0] * friction, state.velocity[1] * friction]
        moving = true
      } else if (state.spinning) {
        state.rotation = [
          wrapTurn(state.rotation[0] + IDLE_SPIN_DEGREES_PER_MS * elapsed),
          state.rotation[1],
        ]
        moving = true
      }

      if (Math.abs(state.targetZoom - state.zoom) > 0.002) {
        state.zoom += (state.targetZoom - state.zoom) * (1 - Math.exp(-elapsed / 140))
        moving = true
      } else {
        state.zoom = state.targetZoom
      }

      draw()
      state.frame = moving ? requestAnimationFrame(step) : 0
      if (!moving) state.lastTime = 0
    },
    [draw]
  )

  const wake = useCallback(() => {
    const state = stateRef.current
    if (state.frame === 0) state.frame = requestAnimationFrame(step)
  }, [step])

  // The effects below start the loop without being re-run each time the drawing changes,
  // which would turn the globe back to where it started.
  const wakeRef = useRef(wake)
  useEffect(() => {
    wakeRef.current = wake
  }, [wake])

  // Redraw when the theme or the servers change, and restart the loop with the new drawing.
  useEffect(() => {
    const state = stateRef.current
    if (state.frame !== 0) cancelAnimationFrame(state.frame)
    state.frame = requestAnimationFrame(step)
    return () => {
      if (state.frame !== 0) cancelAnimationFrame(state.frame)
      state.frame = 0
      state.lastTime = 0
    }
  }, [step])

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const measure = () => {
      const state = stateRef.current
      state.width = element.clientWidth
      state.height = element.clientHeight
      draw()
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [draw])

  // The picture of the Earth is fetched here, which is only once the globe view is open.
  useEffect(() => {
    const canvas = earthCanvasRef.current
    if (!canvas) return
    let cancelled = false
    const image = new Image()
    image.onload = () => {
      if (cancelled) return
      const renderer = createEarthRenderer(canvas, image)
      if (!renderer) return
      earthRef.current = renderer
      setEarthReady(true)
    }
    image.src = EARTH_TEXTURE_PATH
    // A lost graphics context cannot draw any more, so the drawn globe takes over.
    const handleLost = () => {
      earthRef.current = null
      setEarthReady(false)
    }
    canvas.addEventListener('webglcontextlost', handleLost)
    return () => {
      cancelled = true
      image.onload = null
      canvas.removeEventListener('webglcontextlost', handleLost)
      earthRef.current?.dispose()
      earthRef.current = null
    }
  }, [])

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => {
      reducedMotionRef.current = query.matches
      if (query.matches) {
        const state = stateRef.current
        state.spinning = false
        state.velocity = [0, 0]
        if (state.target) {
          state.rotation = state.target
          state.target = null
        }
      }
    }
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])

  // Face the server when its place is known. Without one the globe turns slowly instead,
  // so it is plain that nothing is pinned.
  useEffect(() => {
    const state = stateRef.current
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (homeLongitude !== undefined && homeLatitude !== undefined) {
      const facing = rotationFacing([homeLongitude, homeLatitude])
      state.spinning = false
      if (reduced) {
        state.rotation = facing
        state.target = null
      } else {
        state.rotation = [wrapTurn(facing[0] - 70), facing[1]]
        state.target = facing
      }
    } else {
      state.rotation = START_ROTATION
      state.target = null
      state.spinning = !reduced
    }
    wakeRef.current()
  }, [homeLongitude, homeLatitude])

  // Stop the idle turn while the globe is covered or scrolled out of view.
  useEffect(() => {
    const element = containerRef.current
    const state = stateRef.current
    const unplaced = homeLongitude === undefined
    const allow = (visible: boolean) => {
      state.spinning =
        visible && active && unplaced && !reducedMotionRef.current && !state.drag && !state.touched
      if (state.spinning) wakeRef.current()
    }
    allow(active)
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      allow(entries.some((entry) => entry.isIntersecting))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, homeLongitude])

  // A pinch on a trackpad (or Ctrl and the wheel) zooms. A plain wheel is left alone, so
  // scrolling the page over the globe keeps scrolling the page.
  useEffect(() => {
    const element = canvasRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      const state = stateRef.current
      state.targetZoom = clampZoom(state.targetZoom * Math.exp(-event.deltaY * 0.01))
      if (reducedMotionRef.current) state.zoom = state.targetZoom
      wakeRef.current()
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [])

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const state = stateRef.current
    state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (state.pointers.size === 2) {
      // A second finger: stop turning and start zooming by the distance between the two.
      const [a, b] = [...state.pointers.values()]
      state.pinch = { distance: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1), zoom: state.zoom }
      state.drag = null
      state.velocity = [0, 0]
      state.target = null
      state.spinning = false
      state.touched = true
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    state.drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      startX: event.clientX,
      startY: event.clientY,
    }
    state.target = null
    state.spinning = false
    state.touched = true
    state.velocity = [0, 0]
    event.currentTarget.setPointerCapture(event.pointerId)
    setIsDragging(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const state = stateRef.current
    if (state.pointers.has(event.pointerId)) {
      state.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    }
    if (state.pinch && state.pointers.size >= 2) {
      const [a, b] = [...state.pointers.values()]
      const zoom = clampZoom((state.pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / state.pinch.distance)
      // Follows the fingers directly: easing here would make the globe lag behind them.
      state.zoom = zoom
      state.targetZoom = zoom
      wake()
      return
    }
    const drag = state.drag
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    const radius = globeRadius(state.width, state.height) * state.zoom
    const before = state.rotation
    state.rotation = rotateByDrag(before, dx, dy, radius)
    const elapsed = Math.max(event.timeStamp - drag.time, 1)
    // Kept in degrees per millisecond, so a flick carries on at the speed it was let go.
    state.velocity = [
      wrapTurn(state.rotation[0] - before[0]) / elapsed,
      -(state.rotation[1] - before[1]) / elapsed,
    ]
    state.drag = { ...drag, x: event.clientX, y: event.clientY, time: event.timeStamp }
    wake()
  }

  const endDrag = (event: PointerEvent<HTMLCanvasElement>) => {
    const state = stateRef.current
    state.pointers.delete(event.pointerId)
    if (state.pinch) {
      // The pinch is over once a finger lifts. The finger that stays does not start a turn,
      // so the globe does not jump.
      if (state.pointers.size < 2) state.pinch = null
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // the pointer was already released
      }
      if (state.pointers.size === 0) setIsDragging(false)
      return
    }
    const drag = state.drag
    if (!drag || drag.pointerId !== event.pointerId) return
    state.drag = null
    // A pointer that rested before letting go leaves the globe where it is.
    if (reducedMotionRef.current || event.timeStamp - drag.time > 80) state.velocity = [0, 0]
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // the pointer was already released
    }
    setIsDragging(false)
    wake()

    // While a place is being chosen, a click that was not a drag picks the spot under it.
    const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
    if (editing && event.type === 'pointerup' && moved < 5) {
      const box = event.currentTarget.getBoundingClientRect()
      const x = event.clientX - box.left
      const y = event.clientY - box.top
      const radius = globeRadius(state.width, state.height) * state.zoom
      if (Math.hypot(x - state.width / 2, y - state.height / 2) > radius) return
      const spot = geoOrthographic()
        .translate([state.width / 2, state.height / 2])
        .scale(radius)
        .rotate(state.rotation)
        .invert?.([x, y])
      if (!spot) return
      const point: LonLat = [Math.round(spot[0] * 100) / 100, Math.round(spot[1] * 100) / 100]
      setDraftPoint(point)
      setSaveError(null)
      if (draftName.trim() === '') {
        const near = nearestPlace(point)
        if (near) setDraftName(near.name)
      }
    }
  }

  const turnTo = (rotation: GlobeRotation) => {
    const state = stateRef.current
    state.spinning = false
    state.touched = true
    state.velocity = [0, 0]
    if (reducedMotionRef.current) {
      state.rotation = rotation
      state.target = null
    } else {
      state.target = rotation
    }
    wake()
  }

  const zoomBy = (factor: number) => {
    const state = stateRef.current
    state.targetZoom = clampZoom(state.targetZoom * factor)
    if (reducedMotionRef.current) state.zoom = state.targetZoom
    wake()
  }

  const recentre = () => {
    const state = stateRef.current
    state.targetZoom = 1
    if (reducedMotionRef.current) state.zoom = 1
    turnTo(home ? rotationFacing(home) : START_ROTATION)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLCanvasElement>) => {
    const state = stateRef.current
    const [turn, tilt] = state.target ?? state.rotation
    const moves: Record<string, GlobeRotation> = {
      ArrowLeft: [turn + KEY_STEP_DEGREES, tilt],
      ArrowRight: [turn - KEY_STEP_DEGREES, tilt],
      ArrowUp: [turn, tilt - KEY_STEP_DEGREES],
      ArrowDown: [turn, tilt + KEY_STEP_DEGREES],
    }
    if (moves[event.key]) {
      event.preventDefault()
      const next = moves[event.key]
      turnTo(rotateByDrag([wrapTurn(next[0]), next[1]], 0, 0, 1))
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      zoomBy(1.35)
    } else if (event.key === '-') {
      event.preventDefault()
      zoomBy(1 / 1.35)
    } else if (event.key === 'Home') {
      event.preventDefault()
      recentre()
    }
  }

  const startEditing = () => {
    setDraftName(named?.name === 'This server' ? '' : named?.name ?? '')
    setDraftPoint(home ?? null)
    setSaveError(null)
    setEditing(true)
  }

  const suggestions = editing
    ? searchPlaces(draftName).filter((place) => place.name !== draftName.trim())
    : []

  const handleSave = async () => {
    if (!onSaveLocation || !draftPoint || draftName.trim() === '') return
    setSaving(true)
    setSaveError(null)
    try {
      await onSaveLocation({
        name: draftName.trim(),
        latitude: draftPoint[1],
        longitude: draftPoint[0],
      })
      setEditing(false)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'The location could not be saved')
    } finally {
      setSaving(false)
    }
  }

  const handleRemove = async () => {
    if (!onRemoveLocation) return
    setSaving(true)
    setSaveError(null)
    try {
      await onRemoveLocation()
      setEditing(false)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'The location could not be removed')
    } finally {
      setSaving(false)
    }
  }

  const description =
    placed.length > 0
      ? `Globe showing ${placed.map((server) => server.name).join(', ')}. Drag or use the arrow keys to turn it.`
      : 'Globe. The location of this server is not set. Drag or use the arrow keys to turn it.'

  return (
    <div ref={containerRef} className="relative h-full w-full select-none overflow-hidden">
      <canvas
        ref={earthCanvasRef}
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-300',
          earthReady ? 'opacity-100' : 'opacity-0'
        )}
      />
      <canvas
        ref={canvasRef}
        role="application"
        aria-label={description}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={handleKeyDown}
        // Sideways drags turn the globe and two fingers zoom it; up and down still scroll
        // the page on a phone, so the globe never traps the scroll.
        style={{ touchAction: 'pan-y' }}
        className={cn(
          'absolute inset-0 h-full w-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground-muted',
          isDragging ? 'cursor-grabbing' : editing ? 'cursor-crosshair' : 'cursor-grab'
        )}
      />

      {shown.map((server) => (
        <div
          key={server.id}
          ref={(element) => {
            if (element) pinRefs.current.set(server.id, element)
            else pinRefs.current.delete(server.id)
          }}
          className="pointer-events-none absolute left-0 top-0 z-10 opacity-0 transition-opacity duration-150"
        >
          <span className="absolute -left-3 -top-3 h-6 w-6 rounded-full bg-emerald-500/40 animate-ping motion-reduce:animate-none" />
          <span className="absolute -left-[5px] -top-[5px] h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-background shadow-sm" />
          <span className="absolute left-3 -top-[11px] max-w-[180px] truncate whitespace-nowrap rounded-full border border-default bg-surface-100/95 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs backdrop-blur-md">
            {server.name}
          </span>
        </div>
      ))}

      {editing ? (
        <div className="absolute bottom-3 left-3 z-30 w-64 max-w-[calc(100%-1.5rem)] space-y-2 rounded-2xl border border-default bg-surface-100/95 p-3 shadow-md backdrop-blur-md">
          <label htmlFor="server-location-name" className="block text-xs font-medium text-foreground">
            Where is this server?
          </label>
          <input
            id="server-location-name"
            value={draftName}
            onChange={(event) => {
              setDraftName(event.target.value)
              setSaveError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') handleSave()
              if (event.key === 'Escape') setEditing(false)
            }}
            placeholder="City, or any name"
            maxLength={80}
            autoComplete="off"
            autoFocus
            className="h-8 w-full rounded-full border border-control bg-background px-3 text-xs text-foreground outline-none placeholder:text-foreground-lighter focus:border-foreground-muted"
          />
          {suggestions.length > 0 && (
            <ul className="max-h-28 overflow-y-auto">
              {suggestions.map((place) => (
                <li key={place.name}>
                  <button
                    type="button"
                    onClick={() => {
                      setDraftName(place.name)
                      setDraftPoint([place.longitude, place.latitude])
                      setSaveError(null)
                      turnTo(rotationFacing([place.longitude, place.latitude]))
                    }}
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-foreground-light hover:bg-surface-200 hover:text-foreground"
                  >
                    <MapPin size={11} className="shrink-0" />
                    <span className="truncate">{place.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[11px] text-foreground-lighter">
            {draftPoint
              ? `Pin at ${draftPoint[1].toFixed(2)}, ${draftPoint[0].toFixed(2)}. Click the globe to move it.`
              : 'Pick a city from the list, or click the place on the globe.'}
          </p>
          {saveError && <p className="text-[11px] text-destructive">{saveError}</p>}
          <div className="flex items-center gap-1.5">
            <Button
              type="primary"
              size="tiny"
              loading={saving}
              disabled={!draftPoint || draftName.trim() === '' || saving}
              onClick={handleSave}
            >
              Save
            </Button>
            <Button type="default" size="tiny" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </Button>
            {onRemoveLocation && (
              <Button type="text" size="tiny" disabled={saving} onClick={handleRemove} className="ml-auto">
                Remove
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="absolute bottom-3 left-3 z-20 flex max-w-[calc(100%-7rem)] items-center gap-1.5 rounded-full border border-default bg-surface-100/90 px-3 py-1.5 text-[11px] text-foreground-light shadow-xs backdrop-blur-md">
          {placed.length > 0 ? (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
              <span className="truncate font-medium text-foreground" title={foundHint}>
                {placeSource === 'approximate' && (
                  <span className="font-normal text-foreground-light">About here: </span>
                )}
                {placed[0].name}
              </span>
              {placeSource === 'detected' && (
                <span className="shrink-0 text-foreground-lighter" title={foundHint}>
                  detected
                </span>
              )}
              {placed.length > 1 && (
                <span className="shrink-0 text-foreground-lighter">+{placed.length - 1} more</span>
              )}
            </>
          ) : (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full border border-foreground-lighter" />
              <span className="truncate">
                {named ? `${named.name}: not on the globe yet` : 'Location unknown'}
              </span>
            </>
          )}
          {onSaveLocation && (
            <button
              type="button"
              onClick={startEditing}
              className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:no-underline"
            >
              {placed.length > 0 ? 'Change' : 'Set the city'}
            </button>
          )}
        </div>
      )}

      <div className="absolute bottom-3 right-3 z-20 flex items-center gap-1 rounded-full border border-default bg-surface-100/90 p-1 shadow-xs backdrop-blur-md">
        <GlobeButton label="Zoom out" onClick={() => zoomBy(1 / 1.35)}>
          <Minus size={13} />
        </GlobeButton>
        <GlobeButton label="Zoom in" onClick={() => zoomBy(1.35)}>
          <Plus size={13} />
        </GlobeButton>
        <GlobeButton label={home ? 'Turn back to the server' : 'Reset the view'} onClick={recentre}>
          {home ? <LocateFixed size={13} /> : <RotateCcw size={13} />}
        </GlobeButton>
      </div>
    </div>
  )
}

function GlobeButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-6.5 w-6.5 items-center justify-center rounded-full text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground"
    >
      {children}
    </button>
  )
}

function drawGlobe(
  context: CanvasRenderingContext2D,
  path: GeoPath,
  {
    cx,
    cy,
    radius,
    palette,
    land,
    graticule,
  }: {
    cx: number
    cy: number
    radius: number
    palette: Palette
    land: LandGeometry
    graticule: GeoPermissibleObjects
  }
) {
  // Thin halo of air around the globe.
  const glow = context.createRadialGradient(cx, cy, radius * 0.96, cx, cy, radius * 1.16)
  glow.addColorStop(0, palette.glow)
  glow.addColorStop(1, 'rgba(128, 128, 128, 0)')
  context.fillStyle = glow
  context.beginPath()
  context.arc(cx, cy, radius * 1.16, 0, Math.PI * 2)
  context.fill()

  // Ocean, lit from the upper left.
  const ocean = context.createRadialGradient(
    cx - radius * 0.38,
    cy - radius * 0.42,
    radius * 0.05,
    cx,
    cy,
    radius
  )
  ocean.addColorStop(0, palette.oceanLit)
  ocean.addColorStop(1, palette.oceanShade)
  context.fillStyle = ocean
  context.beginPath()
  context.arc(cx, cy, radius, 0, Math.PI * 2)
  context.fill()

  context.beginPath()
  path(graticule)
  context.strokeStyle = palette.grid
  context.lineWidth = 0.6
  context.stroke()

  context.beginPath()
  path(land)
  context.fillStyle = palette.land
  context.fill()
  context.strokeStyle = palette.coast
  context.lineWidth = 0.5
  context.stroke()

  // The same light over the land, so the whole thing reads as a ball and not a disc.
  const shade = context.createRadialGradient(
    cx - radius * 0.38,
    cy - radius * 0.42,
    0,
    cx,
    cy,
    radius * 1.02
  )
  shade.addColorStop(0, palette.highlight)
  shade.addColorStop(0.45, 'rgba(128, 128, 128, 0)')
  shade.addColorStop(1, palette.shadow)
  context.fillStyle = shade
  context.beginPath()
  context.arc(cx, cy, radius, 0, Math.PI * 2)
  context.fill()

  context.beginPath()
  context.arc(cx, cy, radius, 0, Math.PI * 2)
  context.strokeStyle = palette.rim
  context.lineWidth = 1
  context.stroke()
}

function globeRadius(width: number, height: number): number {
  return Math.max(40, Math.min(width, height) / 2 - 14)
}

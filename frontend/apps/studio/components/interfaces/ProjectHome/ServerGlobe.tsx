import { geoOrthographic } from 'd3-geo'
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

import {
  createDotSheet,
  dotRadius,
  drawBall,
  drawDots,
  drawLines,
  GLOBE_PALETTES,
  globeRadius,
  prepareCanvas,
  type DotSheet,
} from './ServerGlobe.draw'
import { nearestPlace, searchPlaces } from './ServerGlobe.places'
import MapData from '../Settings/Infrastructure/InfrastructureConfiguration/MapData.json'
import {
  clampZoom,
  decodeLand,
  directionOf,
  dotsForRadius,
  isFacingViewer,
  isInView,
  landDots,
  lineBetween,
  rotateByDrag,
  rotationFacing,
  seenFrom,
  swayAfter,
  turnTowards,
  viewAxes,
  wrapTurn,
  type Direction,
  type GlobeRotation,
  type LonLat,
  type WorldTopology,
} from './ServerGlobe.utils'

/** A server that really exists and reports to this Studio. Nothing else is drawn. */
export interface GlobeServer {
  id: string
  name: string
  /** [longitude, latitude], or null when the operator has not said where it is. */
  coordinates: LonLat | null
  /** The id of the server this one is really joined to. A line is drawn between the two. */
  joinedTo?: string
  /** Measured time to that server and back, in milliseconds. Shown on the line. */
  delayMs?: number | null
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

const START_ROTATION: GlobeRotation = [-20, -18]
const IDLE_SPIN_DEGREES_PER_MS = 0.004
/** The slow idle movement is drawn about 30 times a second, which halves the work on a phone. */
const IDLE_FRAME_MS = 30
const KEY_STEP_DEGREES = 12
const GLOBE_HELP = 'Drag or use the arrow keys to turn it, or press Space to stop it.'

interface GlobeState {
  rotation: GlobeRotation
  zoom: number
  targetZoom: number
  /** Where the globe is easing to, if anywhere. */
  target: GlobeRotation | null
  /** Degrees per millisecond left over from a flick. */
  velocity: [number, number]
  /** False while the globe is out of sight, a place is being chosen, or motion is unwanted. */
  mayDrift: boolean
  /** Once someone has turned or zoomed the globe themselves it stays where they left it. */
  touched: boolean
  /** The view of the first server, which the idle movement swings around. */
  home: GlobeRotation | null
  /** How long the globe has been swinging, in milliseconds. */
  swayMs: number
  /** Whether the last frame was only idle movement. */
  idle: boolean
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
  const palette = GLOBE_PALETTES[resolvedTheme?.includes('dark') ? 'dark' : 'light']

  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const ballCanvasRef = useRef<HTMLCanvasElement>(null)
  // What the ball was last drawn for, so it is not drawn again for every frame.
  const ballKeyRef = useRef('')
  const dotsRef = useRef(new Map<number, Float32Array>())
  const sheetRef = useRef<DotSheet | null>(null)
  const pinRefs = useRef(new Map<string, HTMLDivElement>())
  const lineLabelRefs = useRef(new Map<string, HTMLDivElement>())
  const reducedMotionRef = useRef(false)
  const stateRef = useRef<GlobeState>({
    rotation: START_ROTATION,
    zoom: 1,
    targetZoom: 1,
    target: null,
    velocity: [0, 0],
    mayDrift: false,
    touched: false,
    home: null,
    swayMs: 0,
    idle: false,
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

  const land = useMemo(() => decodeLand(MapData as unknown as WorldTopology), [])

  const placed = useMemo(
    () =>
      servers.filter(
        (server): server is GlobeServer & { coordinates: LonLat } => !!server.coordinates
      ),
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
    return [
      {
        id: 'draft',
        name: draftName.trim() || 'New location',
        coordinates: draftPoint,
      },
    ]
  }, [draftName, draftPoint, editing, placed])

  const lines = useMemo(() => {
    if (editing) return []
    return placed.flatMap((server) => {
      const other = placed.find((candidate) => candidate.id === server.joinedTo)
      if (!other || other === server) return []
      const points = lineBetween(other.coordinates, server.coordinates)
      return points.length > 0 ? [{ id: server.id, delayMs: server.delayMs, points }] : []
    })
  }, [editing, placed])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const ballCanvas = ballCanvasRef.current
    const state = stateRef.current
    if (!canvas || !ballCanvas || state.width === 0 || state.height === 0) return

    const { width, height, rotation } = state
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const restingRadius = globeRadius(width, height)
    const radius = restingRadius * state.zoom
    const frame = { width, height, ratio, radius }

    const ballKey = [width, height, ratio, radius.toFixed(2), palette.ball].join('|')
    if (ballKeyRef.current !== ballKey) {
      const ballContext = prepareCanvas(ballCanvas, frame)
      if (ballContext) drawBall(ballContext, frame, palette)
      ballKeyRef.current = ballKey
    }

    const context = prepareCanvas(canvas, frame)
    if (context) {
      const points = dotsForRadius(restingRadius)
      const dots = dotsRef.current.get(points) ?? landDots(land, points)
      dotsRef.current.set(points, dots)
      sheetRef.current = createDotSheet(
        () => document.createElement('canvas'),
        { radius: dotRadius(radius, points), ratio, colour: palette.dot },
        sheetRef.current
      )
      if (sheetRef.current) drawDots(context, frame, rotation, dots, sheetRef.current)
      drawLines(
        context,
        frame,
        rotation,
        lines.map((line) => line.points),
        palette.line
      )
    }

    // Pins and labels are ordinary elements laid over the canvas, moved here with the globe.
    const axes = viewAxes(rotation)
    const place = (element: HTMLElement | undefined, at: Direction, visible: boolean) => {
      if (!element) return
      const [x, y] = seenFrom(axes, at)
      element.style.opacity = visible ? '1' : '0'
      element.style.filter = visible ? 'none' : 'blur(6px)'
      element.style.transform = `translate3d(${width / 2 + x * radius}px, ${height / 2 - y * radius}px, 0)`
    }
    shown.forEach((server) =>
      place(
        pinRefs.current.get(server.id),
        directionOf(server.coordinates),
        isFacingViewer(rotation, server.coordinates)
      )
    )
    lines.forEach((line) => {
      const middle = line.points[Math.floor(line.points.length / 2)]
      place(lineLabelRefs.current.get(line.id), middle, isInView(seenFrom(axes, middle)))
    })
  }, [land, lines, palette, shown])

  const step = useCallback(
    (time: number) => {
      const state = stateRef.current
      if (state.idle && !state.drag && !state.target && time - state.lastTime < IDLE_FRAME_MS) {
        state.frame = requestAnimationFrame(step)
        return
      }
      const elapsed = Math.min(time - (state.lastTime || time), 50)
      state.lastTime = time
      let moving = false
      state.idle = false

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
        }
        // Also on arrival: the next frame starts the idle movement, or finds nothing to do.
        moving = true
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
      } else if (state.mayDrift && !state.touched) {
        if (state.home) {
          state.swayMs += elapsed
          state.rotation = [wrapTurn(state.home[0] + swayAfter(state.swayMs)), state.home[1]]
        } else {
          state.rotation = [
            wrapTurn(state.rotation[0] + IDLE_SPIN_DEGREES_PER_MS * elapsed),
            state.rotation[1],
          ]
        }
        state.idle = true
        moving = true
      }

      if (Math.abs(state.targetZoom - state.zoom) > 0.002) {
        state.zoom += (state.targetZoom - state.zoom) * (1 - Math.exp(-elapsed / 140))
        state.idle = false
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

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => {
      reducedMotionRef.current = query.matches
      if (query.matches) {
        const state = stateRef.current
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

  // Face the server when its place is known, then swing slowly to both sides of it. Without
  // a place the globe turns all the way round, so it is plain that nothing is pinned.
  useEffect(() => {
    const state = stateRef.current
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    state.touched = false
    state.swayMs = 0
    if (homeLongitude !== undefined && homeLatitude !== undefined) {
      const facing = rotationFacing([homeLongitude, homeLatitude])
      state.home = facing
      if (reduced) {
        state.rotation = facing
        state.target = null
      } else {
        state.rotation = [wrapTurn(facing[0] - 70), facing[1]]
        state.target = facing
      }
    } else {
      state.home = null
      state.rotation = START_ROTATION
      state.target = null
    }
    wakeRef.current()
  }, [homeLongitude, homeLatitude])

  // No idle movement while the globe is covered or scrolled out of view, while someone is
  // choosing a place on it, or when the device asks for less motion.
  useEffect(() => {
    const element = containerRef.current
    const state = stateRef.current
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    let visible = true
    const apply = () => {
      state.mayDrift = visible && active && !editing && !query.matches
      if (state.mayDrift) wakeRef.current()
    }
    apply()
    query.addEventListener('change', apply)
    const observer =
      element && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            visible = entries[entries.length - 1]?.isIntersecting ?? true
            apply()
          })
        : null
    if (element) observer?.observe(element)
    return () => {
      state.mayDrift = false
      query.removeEventListener('change', apply)
      observer?.disconnect()
    }
  }, [active, editing])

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
      state.touched = true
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
      state.pinch = {
        distance: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1),
        zoom: state.zoom,
      }
      state.drag = null
      state.velocity = [0, 0]
      state.target = null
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
    state.touched = true
    state.velocity = [0, 0]
    event.currentTarget.setPointerCapture(event.pointerId)
    setIsDragging(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const state = stateRef.current
    if (state.pointers.has(event.pointerId)) {
      state.pointers.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      })
    }
    if (state.pinch && state.pointers.size >= 2) {
      const [a, b] = [...state.pointers.values()]
      const zoom = clampZoom(
        (state.pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / state.pinch.distance
      )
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
    state.drag = {
      ...drag,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
    }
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
    state.touched = true
    if (reducedMotionRef.current) state.zoom = state.targetZoom
    wake()
  }

  const recentre = () => {
    const state = stateRef.current
    state.targetZoom = 1
    if (reducedMotionRef.current) state.zoom = 1
    turnTo(home ? rotationFacing(home) : START_ROTATION)
    // Back where it started, so the idle movement starts again too.
    state.touched = false
    state.swayMs = 0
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
    } else if (event.key === ' ') {
      event.preventDefault()
      state.touched = true
      state.target = null
      state.velocity = [0, 0]
    }
  }

  const startEditing = () => {
    setDraftName(named?.name === 'This server' ? '' : (named?.name ?? ''))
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
      ? `Globe showing ${placed.map((server) => server.name).join(', ')}. ${GLOBE_HELP}`
      : `Globe. The location of this server is not set. ${GLOBE_HELP}`

  return (
    <div ref={containerRef} className="relative h-full w-full select-none overflow-hidden">
      <canvas
        ref={ballCanvasRef}
        aria-hidden
        className="pointer-events-none absolute inset-0 h-full w-full"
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
          className="pointer-events-none absolute left-0 top-0 z-10 opacity-0 transition-[opacity,filter] duration-300 motion-reduce:transition-none"
        >
          <span className="absolute -left-2.5 -top-2.5 h-5 w-5 rounded-full bg-foreground/25 animate-ping [animation-duration:2.4s] motion-reduce:animate-none" />
          <span className="absolute -left-[5px] -top-[5px] h-2.5 w-2.5 rounded-full bg-foreground ring-2 ring-background" />
          <span className="absolute left-0 top-2.5 max-w-[170px] -translate-x-1/2 truncate whitespace-nowrap rounded-md border border-default bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground shadow-xs">
            {server.name}
          </span>
        </div>
      ))}

      {lines.map(
        (line) =>
          typeof line.delayMs === 'number' && (
            <div
              key={line.id}
              ref={(element) => {
                if (element) lineLabelRefs.current.set(line.id, element)
                else lineLabelRefs.current.delete(line.id)
              }}
              className="pointer-events-none absolute left-0 top-0 z-10 opacity-0 transition-[opacity,filter] duration-300 motion-reduce:transition-none"
            >
              <span className="absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-md bg-foreground px-1.5 py-0.5 font-mono text-[10px] text-background">
                {Math.round(line.delayMs)} ms
              </span>
            </div>
          )
      )}

      {editing ? (
        <div className="absolute bottom-3 left-3 z-30 w-64 max-w-[calc(100%-1.5rem)] space-y-2 rounded-2xl border border-default bg-surface-100/95 p-3 shadow-md backdrop-blur-md">
          <label
            htmlFor="server-location-name"
            className="block text-xs font-medium text-foreground"
          >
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
              <Button
                type="text"
                size="tiny"
                disabled={saving}
                onClick={handleRemove}
                className="ml-auto"
              >
                Remove
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="absolute bottom-3 left-3 z-20 flex max-w-[calc(100%-7rem)] items-center gap-1.5 rounded-full border border-default bg-surface-100/90 px-3 py-1.5 text-[11px] text-foreground-light shadow-xs backdrop-blur-md">
          {placed.length > 0 ? (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full bg-foreground" />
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

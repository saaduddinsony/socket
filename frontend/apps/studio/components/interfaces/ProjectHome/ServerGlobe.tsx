import { geoGraticule10, geoOrthographic, geoPath } from 'd3-geo'
import { Check, Copy, LocateFixed, Minus, Plus, RotateCcw } from 'lucide-react'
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
import {
  cn,
  copyToClipboard,
  PopoverContent_Shadcn_,
  PopoverTrigger_Shadcn_,
  Popover_Shadcn_,
} from 'ui'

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
  },
}

const START_ROTATION: GlobeRotation = [-20, -18]
const IDLE_SPIN_DEGREES_PER_MS = 0.004
const KEY_STEP_DEGREES = 12

const LOCATION_SETTINGS = [
  'SOCKET_SERVER_LOCATION=Frankfurt, Germany',
  'SOCKET_SERVER_COORDINATES=50.11,8.68',
].join('\n')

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
  drag: { pointerId: number; x: number; y: number; time: number } | null
  width: number
  height: number
  frame: number
  lastTime: number
}

export function ServerGlobe({ servers, active = true }: ServerGlobeProps) {
  const { resolvedTheme } = useTheme()
  const palette = PALETTES[resolvedTheme?.includes('dark') ? 'dark' : 'light']

  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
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
    width: 0,
    height: 0,
    frame: 0,
    lastTime: 0,
  })

  const [isDragging, setIsDragging] = useState(false)
  const [copied, setCopied] = useState(false)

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
    const path = geoPath(projection, context)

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

    // Pins are ordinary elements laid over the canvas, moved here with the globe.
    placed.forEach((server) => {
      const pin = pinRefs.current.get(server.id)
      if (!pin) return
      const point = projection(server.coordinates)
      const visible = !!point && isFacingViewer(state.rotation, server.coordinates)
      pin.style.opacity = visible ? '1' : '0'
      if (point) pin.style.transform = `translate3d(${point[0]}px, ${point[1]}px, 0)`
    })
  }, [graticule, land, palette, placed])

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
    wake()
  }, [homeLongitude, homeLatitude, wake])

  // Stop the idle turn while the globe is covered or scrolled out of view.
  useEffect(() => {
    const element = containerRef.current
    const state = stateRef.current
    const unplaced = homeLongitude === undefined
    const allow = (visible: boolean) => {
      state.spinning =
        visible && active && unplaced && !reducedMotionRef.current && !state.drag && !state.touched
      if (state.spinning) wake()
    }
    allow(active)
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      allow(entries.some((entry) => entry.isIntersecting))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, homeLongitude, wake])

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const state = stateRef.current
    state.drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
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
    state.drag = { pointerId: drag.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp }
    wake()
  }

  const endDrag = (event: PointerEvent<HTMLCanvasElement>) => {
    const state = stateRef.current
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

  const handleCopy = () => {
    copyToClipboard(LOCATION_SETTINGS)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const description =
    placed.length > 0
      ? `Globe showing ${placed.map((server) => server.name).join(', ')}. Drag or use the arrow keys to turn it.`
      : 'Globe. The location of this server is not set. Drag or use the arrow keys to turn it.'

  return (
    <div ref={containerRef} className="relative h-full w-full select-none overflow-hidden">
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
        // Sideways drags turn the globe; up and down still scroll the page on a phone.
        style={{ touchAction: 'pan-y' }}
        className={cn(
          'absolute inset-0 h-full w-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground-muted',
          isDragging ? 'cursor-grabbing' : 'cursor-grab'
        )}
      />

      {placed.map((server) => (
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

      {/* What the globe is showing, and how to place the server when it is not placed */}
      <div className="absolute bottom-3 left-3 z-20 flex max-w-[calc(100%-7.5rem)] items-center gap-1.5 rounded-full border border-default bg-surface-100/90 px-3 py-1.5 text-[11px] text-foreground-light shadow-xs backdrop-blur-md">
        {placed.length > 0 ? (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
            <span className="truncate font-medium text-foreground">{placed[0].name}</span>
            {placed.length > 1 && (
              <span className="shrink-0 text-foreground-lighter">+{placed.length - 1} more</span>
            )}
          </>
        ) : (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full border border-foreground-lighter" />
            <span className="truncate">
              {named ? `${named.name}: no coordinates set` : 'Server location not set'}
            </span>
            <Popover_Shadcn_>
              <PopoverTrigger_Shadcn_ asChild>
                <button
                  type="button"
                  className="shrink-0 font-medium text-foreground underline underline-offset-2 hover:no-underline"
                >
                  Set it
                </button>
              </PopoverTrigger_Shadcn_>
              <PopoverContent_Shadcn_ side="top" align="start" className="w-[22rem] max-w-[calc(100vw-2rem)] space-y-3 p-4">
                <p className="text-sm font-medium text-foreground">Put this server on the globe</p>
                <p className="text-xs text-foreground-light">
                  Socket cannot tell where a server is, so it does not guess. Add these two
                  settings to the environment of your install (the <code>.env</code> file, or the
                  environment tab of your hosting panel), then restart Studio.
                </p>
                <div className="relative rounded-lg border border-default bg-surface-200 p-3 pr-10">
                  <pre className="overflow-x-auto whitespace-pre font-mono text-[11px] leading-5 text-foreground">
                    {LOCATION_SETTINGS}
                  </pre>
                  <button
                    type="button"
                    onClick={handleCopy}
                    aria-label="Copy the two settings"
                    title="Copy"
                    className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full text-foreground-light hover:bg-surface-300 hover:text-foreground"
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
                <p className="text-xs text-foreground-lighter">
                  The location is any name you like. The coordinates are latitude, then
                  longitude.
                </p>
              </PopoverContent_Shadcn_>
            </Popover_Shadcn_>
          </>
        )}
      </div>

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

function globeRadius(width: number, height: number): number {
  return Math.max(40, Math.min(width, height) / 2 - 14)
}

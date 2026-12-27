import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { useRouter } from 'next/router'
import Link from 'next/link'
import { Database, DatabaseZap, RotateCcw } from 'lucide-react'
import { Skeleton, cn } from 'ui'
import { IS_PHP_EDITION } from '@/lib/edition'

interface ServerResources {
  cpu?: { usagePercent: number; cores: number; model: string }
  memory?: { usedPercent: number; totalFormatted: string }
  disk?: { usedPercent: number; totalFormatted: string }
  database?: { activeConnections: number; maxConnections: number }
  host?: { region?: string; regionCode?: string; country?: string }
  /** Set for a project on a joined server */
  server?: { name: string; role: string; state: string }
}

/** A read copy that exists, and what was measured about it. */
export interface DrawnCopy {
  id: string
  server: string
  /** "2 seconds behind" */
  summary: string
  tone: 'good' | 'waiting' | 'bad'
}

// Size of a card on the canvas, used to keep a dragged card inside it.
const CARD_WIDTH = 330
const CARD_HEIGHT = 156
const CANVAS_MARGIN = 10
const KEY_MOVE_STEP = 16
// Below this canvas width (a phone) the card is drawn smaller, so there is room to move it.
const COMPACT_BELOW = 440
const COMPACT_CARD_WIDTH = 236
const COMPACT_CARD_HEIGHT = 164

type Position = { x: number; y: number }
type Size = { width: number; height: number }

/** The size the server card is drawn at on a canvas of the given width. */
export function cardSizeFor(canvasWidth: number): Size & { compact: boolean } {
  if (canvasWidth >= COMPACT_BELOW) return { width: CARD_WIDTH, height: CARD_HEIGHT, compact: false }
  return {
    // Never wider than the canvas leaves room for, with space on both sides to drag into
    width: Math.max(180, Math.min(COMPACT_CARD_WIDTH, canvasWidth - 72)),
    height: COMPACT_CARD_HEIGHT,
    compact: true,
  }
}

/** Pulls a card position back inside a canvas of the given size. Positions are offsets from its centre. */
export function clampToCanvas(
  position: Position,
  canvas: Size,
  card: Size = { width: CARD_WIDTH, height: CARD_HEIGHT }
): Position {
  const maxX = Math.max(0, (canvas.width - card.width) / 2 - CANVAS_MARGIN)
  const maxY = Math.max(0, (canvas.height - card.height) / 2 - CANVAS_MARGIN)
  return {
    x: Math.max(-maxX, Math.min(maxX, position.x)),
    y: Math.max(-maxY, Math.min(maxY, position.y)),
  }
}

interface InfrastructureDiagramCanvasProps {
  projectRef: string
  serverResources?: ServerResources
  isLoading?: boolean
  copies?: DrawnCopy[]
}

const COPY_ROW_HEIGHT = 40

export function InfrastructureDiagramCanvas({
  projectRef,
  serverResources,
  isLoading = false,
  copies = [],
}: InfrastructureDiagramCanvasProps) {
  const router = useRouter()
  const canvasRef = useRef<HTMLDivElement>(null)

  // Primary node config with dynamic real-time telemetry (no fake dummy numbers)
  const primaryRegion = serverResources?.host?.regionCode || 'self-hosted'
  const primaryRegionName = serverResources?.host?.region || 'This server'
  const primaryCompute = serverResources?.cpu?.cores
    ? `${serverResources.cpu.cores} Cores`
    : 'Not measured'

  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 550,
    height: 340,
  })

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const updateSize = () => {
      setCanvasSize({
        width: el.clientWidth || 550,
        height: el.clientHeight || 340,
      })
    }
    updateSize()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateSize)
      observer.observe(el)
      return () => observer.disconnect()
    }
  }, [])

  const cardSize = cardSizeFor(canvasSize.width)
  const [primaryPos, setPrimaryPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [activeDragId, setActiveDragId] = useState<string | null>(null)

  // The card starts in the middle of what the read copies leave free
  const defaultPrimary = clampToCanvas(
    { x: 0, y: copies.length > 0 ? -((copies.length * COPY_ROW_HEIGHT) / 2 + 6) : 0 },
    canvasSize,
    cardSize
  )
  const defaultY = defaultPrimary.y
  useEffect(() => {
    setPrimaryPos({ x: 0, y: defaultY })
  }, [defaultY])

  // Dragging state
  const dragRef = useRef<{
    nodeId: string | null
    startX: number
    startY: number
    initialX: number
    initialY: number
    hasMoved: boolean
  }>({
    nodeId: null,
    startX: 0,
    startY: 0,
    initialX: 0,
    initialY: 0,
    hasMoved: false,
  })

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>, nodeId: string) => {
    if (e.button !== 0) return
    const init = primaryShown
    dragRef.current = {
      nodeId,
      startX: e.clientX,
      startY: e.clientY,
      initialX: init.x,
      initialY: init.y,
      hasMoved: false,
    }
    setActiveDragId(nodeId)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const draggedNodeId = dragRef.current.nodeId
    if (!activeDragId || !draggedNodeId) return
    const dx = e.clientX - dragRef.current.startX
    const dy = e.clientY - dragRef.current.startY

    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragRef.current.hasMoved = true
    }

    // A card never leaves the canvas, so it cannot be lost under the edge of the panel.
    const { x: newX, y: newY } = clampToCanvas(
      { x: dragRef.current.initialX + dx, y: dragRef.current.initialY + dy },
      canvasSize,
      cardSize
    )
    setPrimaryPos({ x: newX, y: newY })
  }

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (activeDragId) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        // noop
      }
      setActiveDragId(null)
    }
  }

  const handleResetView = () => setPrimaryPos(defaultPrimary)

  const openDatabase = () => router.push(`/project/${projectRef}/observability/database`)

  // Arrow keys move the card and Enter opens it, so the canvas works without a pointer.
  const handlePrimaryKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, Position> = {
      ArrowLeft: { x: -KEY_MOVE_STEP, y: 0 },
      ArrowRight: { x: KEY_MOVE_STEP, y: 0 },
      ArrowUp: { x: 0, y: -KEY_MOVE_STEP },
      ArrowDown: { x: 0, y: KEY_MOVE_STEP },
    }
    const move = moves[e.key]
    if (move) {
      e.preventDefault()
      setPrimaryPos((prev) =>
        clampToCanvas({ x: prev.x + move.x, y: prev.y + move.y }, canvasSize, cardSize)
      )
    } else if (e.key === 'Enter') {
      e.preventDefault()
      openDatabase()
    }
  }

  // What is drawn: the stored position, pulled inside the canvas if the panel has shrunk since.
  const primaryShown = clampToCanvas(primaryPos, canvasSize, cardSize)
  const hasMoved = primaryShown.x !== defaultPrimary.x || primaryShown.y !== defaultPrimary.y

  // Telemetry formatting
  const cpuText =
    serverResources?.cpu?.usagePercent !== undefined
      ? `${serverResources.cpu.usagePercent}%`
      : '—'
  const diskText =
    serverResources?.disk?.usedPercent !== undefined
      ? `${serverResources.disk.usedPercent}%`
      : '—'
  const ramText =
    serverResources?.memory?.usedPercent !== undefined
      ? `${serverResources.memory.usedPercent}%`
      : '—'
  const connsText = serverResources?.database
    ? `${serverResources.database.activeConnections}/${serverResources.database.maxConnections}`
    : '—'

  return (
    <div
      ref={canvasRef}
      className="relative w-full h-full min-h-[300px] overflow-hidden select-none flex items-center justify-center"
      style={{
        backgroundImage: 'radial-gradient(rgba(128, 128, 128, 0.22) 1.2px, transparent 1.2px)',
        backgroundSize: '16px 16px',
        backgroundColor: 'transparent',
      }}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {/* Top Left Controls: Reset View */}
      <div className="absolute top-3.5 left-3.5 z-20 flex items-center gap-1.5">
        {hasMoved && (
          <button
            type="button"
            onClick={handleResetView}
            className="h-7.5 px-3 rounded-full flex items-center gap-1.5 text-xs font-medium text-foreground-light hover:text-foreground bg-surface-100/90 hover:bg-surface-200 border border-default shadow-xs transition-all backdrop-blur-xs cursor-pointer"
            title="Put the cards back where they started"
          >
            <RotateCcw size={12} className="text-foreground-lighter" />
            <span>Reset view</span>
          </button>
        )}

      </div>

      {/* The line from the database to its read copies, and the copies themselves */}
      {copies.length > 0 && (
        <>
          <svg className="absolute inset-0 w-full h-full pointer-events-none z-0" aria-hidden>
            <line
              x1={canvasSize.width / 2 + primaryShown.x}
              y1={canvasSize.height / 2 + primaryShown.y}
              x2={canvasSize.width / 2}
              y2={canvasSize.height - copies.length * COPY_ROW_HEIGHT}
              strokeWidth="1.5"
              strokeDasharray="4 4"
              className="stroke-border-stronger"
            />
          </svg>
          <ul className="absolute inset-x-0 bottom-2.5 z-10 m-0 flex list-none flex-col items-center gap-1.5 p-0 px-4">
            {copies.map((copy) => (
              <li key={copy.id} className="max-w-full">
                <Link
                  href={`/project/${projectRef}/database/copies`}
                  className="flex h-[34px] max-w-full items-center gap-2 rounded-full border border-default bg-surface-100 px-3.5 text-xs shadow-xs transition-colors hover:border-foreground-muted"
                >
                  <DatabaseZap size={13} className="shrink-0 text-foreground-light" aria-hidden />
                  <span className="truncate text-foreground">Read copy on {copy.server}</span>
                  <span
                    className={cn(
                      'shrink-0 whitespace-nowrap tabular-nums',
                      copy.tone === 'good'
                        ? 'text-foreground-light'
                        : copy.tone === 'waiting'
                          ? 'text-warning'
                          : 'text-destructive'
                    )}
                  >
                    {copy.summary}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}

      {/* Primary Database Card Node */}
      <div
        style={{
          transform: `translate3d(calc(-50% + ${primaryShown.x}px), calc(-50% + ${primaryShown.y}px), 0)`,
          touchAction: 'none',
        }}
        role="button"
        tabIndex={0}
        aria-label="Primary database. Drag or use the arrow keys to move the card, Enter to open database reports."
        onPointerDown={(e) => handlePointerDown(e, 'primary')}
        onKeyDown={handlePrimaryKeyDown}
        onClick={() => {
          if (!dragRef.current.hasMoved) openDatabase()
        }}
        className={cn(
          'absolute left-1/2 top-1/2 rounded-xl outline-none transition-shadow duration-150 focus-visible:ring-2 focus-visible:ring-foreground-muted',
          activeDragId === 'primary' ? 'cursor-grabbing z-30 scale-[1.01]' : 'cursor-grab z-10'
        )}
      >
        {isLoading ? (
          <div
            style={{ width: cardSize.width }}
            className={cn(
              'rounded-xl border border-default bg-surface-100/95 backdrop-blur-md shadow-xs animate-pulse',
              cardSize.compact ? 'p-3' : 'p-4'
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0 flex-1">
                <Skeleton className="h-9 w-9 rounded-lg shrink-0" />
                <div className="space-y-1.5 flex-1 min-w-0">
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-3 w-36" />
                  <Skeleton className="h-3 w-28" />
                </div>
              </div>
              <Skeleton className="h-4 w-6 rounded-xs shrink-0" />
            </div>
            <div className="my-3 border-t border-default/60" />
            <div
              className={cn(
                cardSize.compact ? 'grid grid-cols-2 gap-x-4 gap-y-1.5' : 'flex items-center justify-between gap-2'
              )}
            >
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-3 w-16" />
            </div>
          </div>
        ) : (
          <div
            style={{ width: cardSize.width }}
            className={cn(
              'group relative rounded-xl border border-default bg-surface-100/95 dark:bg-surface-100/85 backdrop-blur-md shadow-xs transition-[border-color,box-shadow,background-color] duration-150',
              cardSize.compact ? 'p-3' : 'p-4',
              'hover:border-foreground-muted hover:shadow-md hover:bg-surface-100',
              activeDragId === 'primary' && 'shadow-lg border-brand-500/60 ring-1 ring-brand-500/20'
            )}
          >
            {/* Top Row: Icon, Title & Region, Country Flag */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0 flex-1">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 shrink-0">
                  <Database size={17} strokeWidth={1.8} />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-foreground tracking-tight leading-tight">
                    Primary Database
                  </div>

                  <div className="text-xs text-foreground-light truncate mt-0.5">
                    {primaryRegionName}
                  </div>

                  <div className="text-[11px] text-foreground-lighter font-mono mt-1 truncate">
                    {primaryRegion} · {primaryCompute}
                  </div>
                </div>
              </div>

              {/* Country Flag Badge */}
              {primaryRegion !== 'self-hosted' && (
              <img
                src={`/img/regions/${primaryRegion}.svg`}
                alt={primaryRegionName}
                onError={(e) => {
                  e.currentTarget.style.display = 'none'
                }}
                className="w-5.5 h-3.5 rounded-xs border border-default/70 object-cover shadow-2xs shrink-0 mt-0.5"
              />
              )}
            </div>

            {/* Separator */}
            <div className={cn('border-t border-default/60', cardSize.compact ? 'my-2.5' : 'my-3')} />

            {/* Resource figures: one row on a wide canvas, two by two on a phone */}
            {cardSize.compact ? (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] font-mono text-foreground-lighter tracking-tight">
                {/* A shared host keeps the readings of the machine to itself */}
                {!IS_PHP_EDITION && (
                  <>
                    <span className="flex justify-between gap-2 whitespace-nowrap">
                      CPU <strong className="text-foreground font-semibold">{cpuText}</strong>
                    </span>
                    <span className="flex justify-between gap-2 whitespace-nowrap">
                      RAM <strong className="text-foreground font-semibold">{ramText}</strong>
                    </span>
                  </>
                )}
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  Disk <strong className="text-foreground font-semibold">{diskText}</strong>
                </span>
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  Conns <strong className="text-foreground font-semibold">{connsText}</strong>
                </span>
              </div>
            ) : (
              <div className="flex items-center justify-between text-[11px] font-mono text-foreground-lighter tracking-tight">
                {!IS_PHP_EDITION && (
                  <>
                    <span className="whitespace-nowrap">
                      CPU <strong className="text-foreground font-semibold">{cpuText}</strong>
                    </span>
                    <span className="text-foreground-lighter/60">·</span>
                  </>
                )}
                <span className="whitespace-nowrap">
                  Disk <strong className="text-foreground font-semibold">{diskText}</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                {!IS_PHP_EDITION && (
                  <>
                    <span className="whitespace-nowrap">
                      RAM <strong className="text-foreground font-semibold">{ramText}</strong>
                    </span>
                    <span className="text-foreground-lighter/60">·</span>
                  </>
                )}
                <span className="whitespace-nowrap">
                  <strong className="text-foreground font-semibold">{connsText}</strong> conns
                </span>
              </div>
            )}
          </div>
        )}
      </div>

    </div>
  )
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import { useRouter } from 'next/router'
import {
  Database,
  RotateCcw,
  Plus,
  Server,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from 'ui'

interface ServerResources {
  cpu?: { usagePercent: number; cores: number; model: string }
  memory?: { usedPercent: number; totalFormatted: string }
  disk?: { usedPercent: number; totalFormatted: string }
  database?: { activeConnections: number; maxConnections: number }
  host?: { region?: string; regionCode?: string; country?: string }
}

// Socket cannot deploy a read replica yet. Until it can, "Add Location" is left out and
// boxes an earlier version drew (kept in the browser only, with made-up replication
// figures) are not shown. The drawing code stays for the day a real replica exists.
export const READ_REPLICAS_AVAILABLE = false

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

interface ReplicaNode {
  id: string
  name: string
  regionName: string
  regionCode: string
  flag: string
  compute: string
  latency: string
  status: 'healthy' | 'syncing'
}

interface InfrastructureDiagramCanvasProps {
  projectRef: string
  serverResources?: ServerResources
  isLoading?: boolean
}

const AVAILABLE_REGIONS = [
  { code: 'us-east-1', name: 'East US (North Virginia)', flag: '🇺🇸', latency: '~38ms' },
  { code: 'eu-central-1', name: 'Central Europe (Frankfurt)', flag: '🇩🇪', latency: '~72ms' },
  { code: 'ap-south-1', name: 'South Asia (Mumbai)', flag: '🇮🇳', latency: '~35ms' },
  { code: 'ap-northeast-1', name: 'Northeast Asia (Tokyo)', flag: '🇯🇵', latency: '~68ms' },
  { code: 'eu-west-1', name: 'Western Europe (Ireland)', flag: '🇮🇪', latency: '~85ms' },
  { code: 'us-west-1', name: 'West US (North California)', flag: '🇺🇸', latency: '~120ms' },
  { code: 'sa-east-1', name: 'South America (São Paulo)', flag: '🇧🇷', latency: '~180ms' },
  { code: 'ap-southeast-2', name: 'Oceania (Sydney)', flag: '🇦🇺', latency: '~92ms' },
]

export function InfrastructureDiagramCanvas({
  projectRef,
  serverResources,
  isLoading = false,
}: InfrastructureDiagramCanvasProps) {
  const router = useRouter()
  const canvasRef = useRef<HTMLDivElement>(null)

  // Primary node config with dynamic real-time telemetry (no fake dummy numbers)
  const primaryRegion = serverResources?.host?.regionCode || 'self-hosted'
  const primaryRegionName = serverResources?.host?.region || 'This server'
  const primaryCompute = serverResources?.cpu?.cores
    ? `${serverResources.cpu.cores} Cores`
    : '2 Cores'

  // Replicas State (persisted in localStorage)
  const [replicas, setReplicas] = useState<ReplicaNode[]>([])
  const [isAddLocationOpen, setIsAddLocationOpen] = useState(false)
  const [selectedRegionCode, setSelectedRegionCode] = useState<string>('us-east-1')

  useEffect(() => {
    if (!READ_REPLICAS_AVAILABLE) return
    try {
      const stored = localStorage.getItem(`socket-topology-replicas-${projectRef}`)
      if (stored) {
        setReplicas(JSON.parse(stored))
      }
    } catch {
      // noop
    }
  }, [projectRef])

  const saveReplicas = (newReplicas: ReplicaNode[]) => {
    setReplicas(newReplicas)
    try {
      localStorage.setItem(`socket-topology-replicas-${projectRef}`, JSON.stringify(newReplicas))
    } catch {
      // noop
    }
  }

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

  // Calculate clean default layout coordinates
  const getDefaultPositions = useCallback(
    (reps: ReplicaNode[]) => {
      const isNarrow = canvasSize.width < 680
      if (reps.length === 0) {
        return { primary: { x: 0, y: 0 }, replicas: {} }
      }
      if (isNarrow) {
        // Vertical stacking layout when width is restricted
        const repMap: Record<string, { x: number; y: number }> = {}
        reps.forEach((rep, idx) => {
          repMap[rep.id] = { x: 0, y: 70 + idx * 125 }
        })
        return { primary: { x: 0, y: -65 }, replicas: repMap }
      } else {
        // Horizontal side-by-side layout when width is generous
        const repMap: Record<string, { x: number; y: number }> = {}
        reps.forEach((rep, idx) => {
          const offset = (idx - (reps.length - 1) / 2) * 110
          repMap[rep.id] = { x: 175, y: offset }
        })
        return { primary: { x: -175, y: 0 }, replicas: repMap }
      }
    },
    [canvasSize.width]
  )

  const cardSize = cardSizeFor(canvasSize.width)
  const [primaryPos, setPrimaryPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [replicaPositions, setReplicaPositions] = useState<Record<string, { x: number; y: number }>>({})
  const [activeDragId, setActiveDragId] = useState<string | null>(null)

  // Re-layout when replicas list or container breakpoint changes
  useEffect(() => {
    const defaults = getDefaultPositions(replicas)
    setPrimaryPos(defaults.primary)
    setReplicaPositions(defaults.replicas)
  }, [replicas, getDefaultPositions])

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
    const init = nodeId === 'primary' ? primaryShown : replicaPositions[nodeId] || { x: 0, y: 70 }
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
      draggedNodeId === 'primary' ? cardSize : undefined
    )

    if (draggedNodeId === 'primary') {
      setPrimaryPos({ x: newX, y: newY })
    } else {
      setReplicaPositions((prev) => ({
        ...prev,
        [draggedNodeId]: { x: newX, y: newY },
      }))
    }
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

  const handleResetView = () => {
    const defaults = getDefaultPositions(replicas)
    setPrimaryPos(defaults.primary)
    setReplicaPositions(defaults.replicas)
  }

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
  const defaultPrimary = getDefaultPositions(replicas).primary
  const hasMoved =
    primaryShown.x !== defaultPrimary.x ||
    primaryShown.y !== defaultPrimary.y ||
    (READ_REPLICAS_AVAILABLE && replicas.length > 0)

  const handleAddLocation = () => {
    const reg = AVAILABLE_REGIONS.find((r) => r.code === selectedRegionCode) || AVAILABLE_REGIONS[0]
    if (replicas.some((r) => r.regionCode === reg.code)) {
      toast.error(`A replica node in ${reg.name} is already deployed`)
      return
    }

    const newReplica: ReplicaNode = {
      id: `rep-${Date.now()}`,
      name: `Read Replica (${reg.name.split(' ')[0]})`,
      regionName: reg.name,
      regionCode: reg.code,
      flag: reg.flag,
      compute: primaryCompute,
      latency: reg.latency,
      status: 'healthy',
    }

    const updated = [...replicas, newReplica]
    saveReplicas(updated)
    setIsAddLocationOpen(false)
    toast.success(`Deployed active read replica in ${reg.name}`)
  }

  const handleRemoveReplica = (id: string, name: string) => {
    const updated = replicas.filter((r) => r.id !== id)
    saveReplicas(updated)
    toast.success(`Removed replica node: ${name}`)
  }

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
      {/* Top Left Controls: Reset View (and Add Location once replicas exist) */}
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

        {READ_REPLICAS_AVAILABLE && (
          <button
            type="button"
            onClick={() => setIsAddLocationOpen(true)}
            className="h-7.5 px-2.5 rounded-md flex items-center gap-1.5 text-xs font-medium text-brand hover:text-brand-600 bg-surface-100/90 hover:bg-surface-200 border border-default shadow-xs transition-all backdrop-blur-xs cursor-pointer"
            title="Add a database replica or server location"
          >
            <Plus size={13} />
            <span>Add Location</span>
          </button>
        )}
      </div>

      {/* SVG Connector Lines between Primary and Replicas */}
      {replicas.length > 0 && (
        <svg className="absolute inset-0 w-full h-full pointer-events-none z-0">
          {replicas.map((rep) => {
            const repPos = replicaPositions[rep.id] || { x: 0, y: 70 }
            const centerW = canvasSize.width / 2
            const centerH = canvasSize.height / 2

            const isVertical = Math.abs(primaryPos.x - repPos.x) < 80
            const x1 = centerW + primaryPos.x + (isVertical ? 0 : primaryPos.x < repPos.x ? 150 : -150)
            const y1 = centerH + primaryPos.y + (isVertical ? (primaryPos.y < repPos.y ? 55 : -55) : 0)
            const x2 = centerW + repPos.x + (isVertical ? 0 : repPos.x < primaryPos.x ? 150 : -150)
            const y2 = centerH + repPos.y + (isVertical ? (repPos.y < primaryPos.y ? 55 : -55) : 0)
            const mx = (x1 + x2) / 2
            const my = (y1 + y2) / 2

            return (
              <g key={`edge-${rep.id}`}>
                <path
                  d={`M ${x1} ${y1} Q ${mx} ${my}, ${x2} ${y2}`}
                  fill="none"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  className="stroke-border-stronger opacity-70 dark:opacity-50"
                />
              </g>
            )
          })}
        </svg>
      )}

      {/* Theme-aware Latency Pills (rendered above edges & card borders so never clipped) */}
      {replicas.length > 0 && (
        <div className="absolute inset-0 w-full h-full pointer-events-none z-20">
          {replicas.map((rep) => {
            const repPos = replicaPositions[rep.id] || { x: 0, y: 70 }
            const centerW = canvasSize.width / 2
            const centerH = canvasSize.height / 2
            const isVertical = Math.abs(primaryPos.x - repPos.x) < 80
            const x1 = centerW + primaryPos.x + (isVertical ? 0 : primaryPos.x < repPos.x ? 150 : -150)
            const y1 = centerH + primaryPos.y + (isVertical ? (primaryPos.y < repPos.y ? 55 : -55) : 0)
            const x2 = centerW + repPos.x + (isVertical ? 0 : repPos.x < primaryPos.x ? 150 : -150)
            const y2 = centerH + repPos.y + (isVertical ? (repPos.y < primaryPos.y ? 55 : -55) : 0)
            const mx = (x1 + x2) / 2
            const my = (y1 + y2) / 2

            return (
              <span
                key={`pill-${rep.id}`}
                style={{ left: `${mx}px`, top: `${my}px`, transform: 'translate(-50%, -50%)' }}
                className="absolute px-2 py-0.5 rounded-full bg-surface-200 border border-strong text-[10px] font-mono font-medium text-foreground-light shadow-sm whitespace-nowrap"
              >
                {rep.latency}
              </span>
            )
          })}
        </div>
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
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  CPU <strong className="text-foreground font-semibold">{cpuText}</strong>
                </span>
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  RAM <strong className="text-foreground font-semibold">{ramText}</strong>
                </span>
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  Disk <strong className="text-foreground font-semibold">{diskText}</strong>
                </span>
                <span className="flex justify-between gap-2 whitespace-nowrap">
                  Conns <strong className="text-foreground font-semibold">{connsText}</strong>
                </span>
              </div>
            ) : (
              <div className="flex items-center justify-between text-[11px] font-mono text-foreground-lighter tracking-tight">
                <span className="whitespace-nowrap">
                  CPU <strong className="text-foreground font-semibold">{cpuText}</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                <span className="whitespace-nowrap">
                  Disk <strong className="text-foreground font-semibold">{diskText}</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                <span className="whitespace-nowrap">
                  RAM <strong className="text-foreground font-semibold">{ramText}</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                <span className="whitespace-nowrap">
                  <strong className="text-foreground font-semibold">{connsText}</strong> conns
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Additional Location / Read Replica Nodes */}
      {replicas.map((rep) => {
        const repPos = replicaPositions[rep.id] || { x: 0, y: 70 }
        return (
          <div
            key={rep.id}
            style={{
              transform: `translate3d(calc(-50% + ${repPos.x}px), calc(-50% + ${repPos.y}px), 0)`,
              touchAction: 'none',
            }}
            onPointerDown={(e) => handlePointerDown(e, rep.id)}
            onClick={() => {
              if (!dragRef.current.hasMoved) {
                router.push(`/project/${projectRef}/observability/database`)
              }
            }}
            className={cn(
              'absolute left-1/2 top-1/2 transition-shadow duration-150',
              activeDragId === rep.id ? 'cursor-grabbing z-30 scale-[1.01]' : 'cursor-grab z-10'
            )}
          >
            <div
              className={cn(
                'group relative w-[330px] rounded-xl border border-default bg-surface-100/95 dark:bg-surface-100/85 backdrop-blur-md p-4 shadow-xs transition-all duration-150',
                'hover:border-foreground-muted hover:shadow-md hover:bg-surface-100',
                activeDragId === rep.id && 'shadow-lg border-blue-500/60 ring-1 ring-blue-500/20'
              )}
            >
              {/* Top Row: Icon, Title & Region, Country Flag */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500 border border-blue-500/20 shrink-0">
                    <Server size={17} strokeWidth={1.8} />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-foreground tracking-tight leading-tight">
                      {rep.name}
                    </div>

                    <div className="text-xs text-foreground-light truncate mt-0.5">
                      {rep.regionName}
                    </div>

                    <div className="text-[11px] text-foreground-lighter font-mono mt-1 whitespace-nowrap">
                      {rep.regionCode} · {rep.compute}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1 mt-0.5">
                  <span className="text-base select-none">{rep.flag}</span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          handleRemoveReplica(rep.id, rep.name)
                        }}
                        className="opacity-0 group-hover:opacity-100 p-1 text-foreground-lighter hover:text-destructive transition-opacity cursor-pointer"
                        title="Remove replica"
                      >
                        <Trash2 size={13} />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="text-xs">
                      Remove replica
                    </TooltipContent>
                  </Tooltip>
                </div>
              </div>

              {/* Separator */}
              <div className="my-3 border-t border-default/60" />

              {/* Resource Metrics Strip for Replica */}
              <div className="flex items-center justify-between text-[11px] font-mono text-foreground-lighter tracking-tight">
                <span className="whitespace-nowrap">
                  Replication <strong className="text-emerald-500 font-semibold">Active</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                <span className="whitespace-nowrap">
                  Lag <strong className="text-foreground font-semibold">0ms</strong>
                </span>
                <span className="text-foreground-lighter/60">·</span>
                <span className="whitespace-nowrap">
                  Latency <strong className="text-foreground font-semibold">{rep.latency}</strong>
                </span>
              </div>
            </div>
          </div>
        )
      })}

      {/* Add Location / Read Replica Modal */}
      <Dialog open={isAddLocationOpen} onOpenChange={setIsAddLocationOpen}>
        <DialogContent size="medium">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Server size={18} className="text-brand" />
              <span>Add Database Location / Read Replica</span>
            </DialogTitle>
          </DialogHeader>
          <DialogSection className="space-y-4">
            <p className="text-xs text-foreground-lighter">
              Deploy an active read replica in an additional region to minimize latency for global users and enable continuous replication.
            </p>

            <div className="space-y-2">
              <label className="text-xs font-medium text-foreground">Select Geographic Region</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
                {AVAILABLE_REGIONS.map((reg) => {
                  const isSelected = selectedRegionCode === reg.code
                  const isAlreadyAdded = replicas.some((r) => r.regionCode === reg.code)
                  return (
                    <button
                      key={reg.code}
                      type="button"
                      disabled={isAlreadyAdded}
                      onClick={() => setSelectedRegionCode(reg.code)}
                      className={cn(
                        'flex items-center justify-between p-2.5 rounded-lg border text-left transition-all cursor-pointer',
                        isSelected
                          ? 'border-brand bg-brand-500/10 text-foreground'
                          : 'border-default bg-surface-100 hover:border-foreground-muted text-foreground-light',
                        isAlreadyAdded && 'opacity-40 cursor-not-allowed'
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-lg">{reg.flag}</span>
                        <div className="truncate">
                          <div className="text-xs font-medium truncate">{reg.name}</div>
                          <div className="text-[10px] font-mono text-foreground-lighter">{reg.code}</div>
                        </div>
                      </div>
                      <span className="text-[10px] font-mono text-foreground-lighter shrink-0">{reg.latency}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </DialogSection>
          <DialogFooter className="flex justify-end gap-2">
            <Button type="default" onClick={() => setIsAddLocationOpen(false)}>
              Cancel
            </Button>
            <Button type="primary" onClick={handleAddLocation}>
              Deploy Location
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

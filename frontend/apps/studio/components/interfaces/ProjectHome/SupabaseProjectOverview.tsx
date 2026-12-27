import { IS_PLATFORM, useParams } from 'common'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import {
  Activity,
  Archive,
  Check,
  Cpu,
  Database,
  GitBranch,
  Github,
  Globe2,
  Layers,
  Network,
  Sparkles,
} from 'lucide-react'
import Link from 'next/link'
import { type ComponentProps, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Badge, cn, Skeleton } from 'ui'

import dynamic from 'next/dynamic'
import { ClientLibrary } from '@/components/interfaces/Home/ClientLibrary'
import { EXAMPLE_PROJECTS } from '@/components/interfaces/Home/Home.constants'
import { FirstStepsChecklist } from '@/components/interfaces/ProjectHome/FirstStepsChecklist'
import { OverviewStats } from '@/components/interfaces/ProjectHome/OverviewStats'
import { WhatsNew } from '@/components/interfaces/ProjectHome/WhatsNew'
import { summarizeRequests } from '@/components/interfaces/ProjectHome/requestSummary'
import { ProjectConnectionPopover } from '@/components/interfaces/ProjectHome/ProjectConnectionPopover'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import { useBranchesQuery, type Branch } from '@/data/branches/branches-query'
import { useServerMetricsQuery } from '@/data/analytics/server-metrics-query'
import { useBackupsQuery, type DatabaseBackup } from '@/data/database/backups-query'
import { useReadCopiesQuery } from '@/data/database/read-copies-query'
import { useMigrationsQuery } from '@/data/database/migrations-query'
import { useCustomContent } from '@/hooks/custom-content/useCustomContent'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { useSidebarManagerSnapshot } from '@/state/sidebar-manager-state'
import type { PlacedServer } from '@/lib/api/self-hosted/project-servers'
import { describeCopy } from '@/lib/read-copies'
import { EMPTY_ARR } from '@/lib/void'
import { IS_PHP_EDITION, isInEdition } from '@/lib/edition'

// The globe and the world map it draws are only fetched when the globe view is opened.
const ServerGlobe = dynamic(() => import('./ServerGlobe').then((m) => m.ServerGlobe), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center">
      <Skeleton className="h-44 w-44 rounded-full" />
    </div>
  ),
})

const InfrastructureDiagramCanvas = dynamic(
  () => import('./InfrastructureDiagramCanvas').then((m) => m.InfrastructureDiagramCanvas),
  { ssr: false }
)

dayjs.extend(relativeTime)

interface ServerResourcesResponse {
  cpu: {
    usagePercent: number
    cores: number
    model: string
  }
  memory: {
    usedPercent: number
    usedFormatted: string
    totalFormatted: string
  }
  disk: {
    usedPercent: number
    usedFormatted: string
    totalFormatted: string
  }
  database: {
    activeConnections: number
    maxConnections: number
    size: string
    status: string
    version?: string
  }
  host: {
    hostname: string
    platform: string
    arch: string
    /** The operator's own name for where the server is, or "This server" when unset. */
    region?: string
    regionCode?: string
    /** [longitude, latitude], or null until the operator sets it. */
    coordinates?: [number, number] | null
    locationConfigured?: boolean
    /** 'dashboard' when the place was set here, 'environment' when it comes from the settings file. */
    locationSource?: 'dashboard' | 'environment' | 'detected' | 'approximate' | 'none'
    locationDetectedVia?: string
  }
  /** The server this project runs on */
  server?: { id: string; name: string; role: 'main' | 'joined'; state: string }
  /** That server first, then the others of this Socket, with the links between them */
  servers?: PlacedServer[]
}

const NO_SERVERS: PlacedServer[] = [{ id: 'main', name: '', coordinates: null }]

/** A tile that leads to a page this edition does not have is not shown. */
const EditionLink = (props: ComponentProps<typeof Link>) =>
  isInEdition(String(props.href)) ? <Link {...props} /> : null

export function SupabaseProjectOverview() {
  const { ref } = useParams()
  const projectRef = typeof ref === 'string' ? ref : ref?.[0]
  const { data: project } = useSelectedProjectQuery()
  const { data: organization } = useSelectedOrganizationQuery()

  const [canvasMode, setCanvasMode] = useState<'node' | 'map'>('node')
  const [globeOpened, setGlobeOpened] = useState(false)
  const { activeSidebar } = useSidebarManagerSnapshot()
  const isSidebarOpen = Boolean(activeSidebar)

  // Fetch real-time hardware telemetry from Socket server
  const { data: serverResources, isPending: isLoadingResources } = useQuery<ServerResourcesResponse>({
    queryKey: ['project-overview-server-resources', projectRef],
    queryFn: async () => {
      const res = await fetch(
        `/api/platform/infrastructure/server-resources?ref=${encodeURIComponent(projectRef ?? 'default')}`
      )
      if (!res.ok) throw new Error('Failed to fetch server resources')
      return res.json()
    },
    enabled: !!projectRef,
    refetchInterval: 10000,
  })
  const joinedServer = serverResources?.server?.role === 'joined' ? serverResources.server : null
  const outOfContact = !!joinedServer && joinedServer.state !== 'connected'

  // Read copies of this project's database, drawn next to it
  const { data: copyList } = useReadCopiesQuery(projectRef)
  const drawnCopies = useMemo(
    () =>
      (copyList?.copies ?? []).map((copy) => ({
        id: copy.id,
        server: copy.server.name,
        summary: describeCopy(copy).label,
        tone: describeCopy(copy).tone,
      })),
    [copyList]
  )

  // Setting or removing this server's place on the globe, then reading it back.
  const queryClient = useQueryClient()
  const changeServerLocation = async (
    place: { name: string; latitude: number; longitude: number } | null
  ) => {
    const headers = { 'Content-Type': 'application/json' }
    const res = joinedServer
      ? await fetch(`/api/self-hosted/servers/${joinedServer.id}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            location: place?.name ?? '',
            coordinates: place ? `${place.latitude},${place.longitude}` : '',
          }),
        })
      : await fetch('/api/self-hosted/server-location', {
          method: place ? 'PUT' : 'DELETE',
          headers,
          body: place ? JSON.stringify(place) : undefined,
        })
    if (!res.ok) {
      const body = await res.json().catch(() => null)
      throw new Error(body?.message ?? 'The location could not be saved')
    }
    await queryClient.invalidateQueries({ queryKey: ['project-overview-server-resources'] })
  }

  // What the API gateway counted in the last hour. Missing numbers show as a dash.
  const { data: serverMetrics } = useServerMetricsQuery(projectRef, '60m')
  const requestSummary = useMemo(() => summarizeRequests(serverMetrics), [serverMetrics])

  // Branches
  const { data: branchesData, isPending: isLoadingBranches } = useBranchesQuery({
    projectRef: project?.parent_project_ref ?? project?.ref,
  })
  const latestNonDefaultBranch = useMemo(() => {
    const list = (branchesData ?? []).filter((b: Branch) => !b.is_default)
    if (list.length === 0) return undefined
    return list
      .slice()
      .sort(
        (a: Branch, b: Branch) =>
          new Date(b.created_at ?? b.updated_at).valueOf() -
          new Date(a.created_at ?? a.updated_at).valueOf()
      )[0]
  }, [branchesData])

  // Migrations
  const { data: migrationsData = EMPTY_ARR, isPending: isLoadingMigrations } = useMigrationsQuery({
    projectRef: project?.ref,
    projectStatus: project?.status,
    connectionString: project?.connectionString,
  })
  const latestMigration = useMemo(() => migrationsData[0], [migrationsData])

  // Backups
  const { data: backupsData, isPending: isLoadingBackups } = useBackupsQuery({
    projectRef: project?.ref,
    projectStatus: project?.status,
  })
  const latestBackup = useMemo(() => {
    const list = backupsData?.backups ?? []
    if (list.length === 0) return undefined
    return list
      .slice()
      .sort((a: DatabaseBackup, b: DatabaseBackup) => new Date(b.inserted_at).valueOf() - new Date(a.inserted_at).valueOf())[0]
  }, [backupsData])

  // Client libraries
  const { projectHomepageClientLibraries: clientLibraries } = useCustomContent([
    'project_homepage:client_libraries',
  ])

  const projectName = project?.name ?? 'Default Project'
  const isHealthy = project?.status !== 'INACTIVE' && !outOfContact

  return (
    <div className="w-full pb-20">
      <ScaffoldContainer size="large">
        <ScaffoldSection isFullWidth>
          <div className="flex flex-col gap-8 pt-4">
            {/* Top Header */}
            <div className="flex flex-col gap-1">
              <h1 className="text-3xl font-semibold text-foreground tracking-tight m-0">
                {projectName}
              </h1>
              <div className="flex items-center gap-3">
                <ProjectConnectionPopover projectRef={projectRef} />
              </div>
            </div>

            <WhatsNew />
            <FirstStepsChecklist projectRef={projectRef} />

            {/* Main 2-Column Hero Grid: 6 Status Cards (Left) + Topology Canvas (Right) */}
            <div
              className={cn(
                'grid gap-6 items-stretch transition-all duration-300 ease-in-out',
                isSidebarOpen ? 'grid-cols-1 min-[1800px]:grid-cols-12' : 'grid-cols-1 lg:grid-cols-12'
              )}
            >
              {/* Left Column: Adaptive Grid of Metadata Cards */}
              <div
                data-tour="metrics-card"
                className={cn(
                  'grid gap-3.5 transition-all duration-300 ease-in-out',
                  isSidebarOpen
                    ? 'min-[1800px]:col-span-6 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 min-[1800px]:grid-cols-2'
                    : 'lg:col-span-6 grid-cols-1 sm:grid-cols-2'
                )}
              >
                {/* 1. STATUS */}
                <EditionLink
                  href={`/project/${projectRef}/observability`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0">
                    <div className="grid grid-cols-3 gap-1 p-0.5">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    </div>
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      STATUS
                    </div>
                    <div className="text-sm font-medium text-foreground truncate mt-0.5">
                      {isLoadingResources ? (
                        <Skeleton className="h-4 w-16" />
                      ) : isHealthy ? (
                        'Healthy'
                      ) : outOfContact ? (
                        'Server out of contact'
                      ) : (
                        'Unhealthy'
                      )}
                    </div>
                  </div>
                </EditionLink>

                {/* 2. COMPUTE SIZE */}
                <EditionLink
                  href={`/project/${projectRef}/infrastructure`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                    <Cpu size={18} />
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      COMPUTE SIZE
                    </div>
                    <div className="text-sm font-medium text-foreground truncate mt-0.5 flex items-center gap-1.5">
                      {isLoadingResources ? (
                        <Skeleton className="h-5 w-28 rounded-xs" />
                      ) : serverResources?.cpu?.cores ? (
                        <Badge variant="outline" className="text-[10px] uppercase font-mono px-1.5 py-0">
                          {serverResources.cpu.cores} Cores · {serverResources.memory.totalFormatted}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px] uppercase font-mono px-1.5 py-0">
                          {outOfContact ? 'Not measured' : 'DEDICATED'}
                        </Badge>
                      )}
                    </div>
                  </div>
                </EditionLink>

                {/* 3. GITHUB */}
                <EditionLink
                  href={`/project/${projectRef}/settings/integrations`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                    <Github size={18} />
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      GITHUB
                    </div>
                    <div className="text-sm font-medium text-foreground-lighter truncate mt-0.5">
                      No repository connected
                    </div>
                  </div>
                </EditionLink>

                {/* 4. RECENT BRANCH */}
                <EditionLink
                  href={`/project/${projectRef}/branches`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                    <GitBranch size={18} />
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      RECENT BRANCH
                    </div>
                    <div className="text-sm font-medium text-foreground-lighter truncate mt-0.5">
                      {IS_PLATFORM && isLoadingBranches ? (
                        <Skeleton className="h-4 w-16" />
                      ) : (
                        latestNonDefaultBranch?.name ?? 'No branches'
                      )}
                    </div>
                  </div>
                </EditionLink>

                {/* 5. LAST MIGRATION */}
                <EditionLink
                  href={`/project/${projectRef}/database/migrations`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                    <Database size={18} />
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      LAST MIGRATION
                    </div>
                    <div className="text-sm font-medium text-foreground truncate mt-0.5">
                      {isLoadingMigrations ? (
                        <Skeleton className="h-4 w-20" />
                      ) : latestMigration ? (
                        latestMigration.name
                      ) : (
                        <span className="text-foreground-lighter">No migrations</span>
                      )}
                    </div>
                  </div>
                </EditionLink>

                {/* What a shared host can say about itself, in place of the server's own tiles */}
                {IS_PHP_EDITION && (
                  <>
                <Link
                      href={`/project/${projectRef}/database/tables`}
                      className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                    >
                      <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                        <Database size={18} />
                      </div>
                      <div className="truncate">
                        <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                          DATABASE
                        </div>
                        <div className="text-sm font-medium text-foreground truncate mt-0.5">
                          {serverResources?.database?.size ?? '–'} · {serverResources?.database?.version ?? ''}
                        </div>
                      </div>
                    </Link>
                <Link
                      href={`/project/${projectRef}/observability`}
                      className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                    >
                      <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                        <Cpu size={18} />
                      </div>
                      <div className="truncate">
                        <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                          RUNS ON
                        </div>
                        <div className="text-sm font-medium text-foreground truncate mt-0.5">
                          {serverResources?.host?.platform ?? '–'}
                        </div>
                      </div>
                    </Link>
                  </>
                )}

                {/* 6. LAST BACKUP */}
                <EditionLink
                  href={`/project/${projectRef}/database/backups/scheduled`}
                  className="rounded-xl border border-default bg-surface-100 p-4 flex items-center gap-3.5 shadow-sm hover:border-foreground-muted hover:-translate-y-0.5 hover:shadow-md transition-all duration-200 group"
                >
                  <div className="h-11 w-11 rounded-lg bg-surface-200/80 border border-default flex items-center justify-center shrink-0 text-foreground-light">
                    <Archive size={18} />
                  </div>
                  <div className="truncate">
                    <div className="text-[10px] font-semibold text-foreground-lighter tracking-wider uppercase">
                      LAST BACKUP
                    </div>
                    <div className="text-sm font-medium text-foreground truncate mt-0.5">
                      {IS_PLATFORM && isLoadingBackups ? (
                        <Skeleton className="h-4 w-20" />
                      ) : latestBackup ? (
                        dayjs(latestBackup.inserted_at).fromNow()
                      ) : (
                        <span className="text-foreground-lighter">No backups</span>
                      )}
                    </div>
                  </div>
                </EditionLink>
              </div>

              {/* Right Column: Interactive Dot-Matrix Canvas with Primary Database Card */}
              {/* Right Column: Unified Infrastructure Canvas & World Map */}
              <div
                className={cn(
                  'relative flex flex-col justify-between rounded-xl border border-default bg-surface-100/40 h-full min-h-[340px] shadow-sm overflow-hidden transition-all duration-300 ease-in-out',
                  isSidebarOpen ? 'min-[1800px]:col-span-6' : 'lg:col-span-6'
                )}
              >
                {/* Top Right Canvas Mode Toggle Controls */}
                <div className="absolute top-3.5 right-3.5 z-20">
                  <div
                    role="group"
                    aria-label="How to show the servers"
                    className="inline-flex items-center gap-1 rounded-full border border-default bg-surface-100/90 p-1 shadow-sm backdrop-blur-md"
                  >
                    {(
                      [
                        { mode: 'node', label: 'Show servers as a diagram', Icon: Network },
                        { mode: 'map', label: 'Show servers on the globe', Icon: Globe2 },
                      ] as const
                    ).map(({ mode, label, Icon }) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          setCanvasMode(mode)
                          if (mode === 'map') setGlobeOpened(true)
                        }}
                        title={label}
                        aria-label={label}
                        aria-pressed={canvasMode === mode}
                        // The selected button is the inverse of the page in both themes, and its
                        // icon takes the colour of the text, so it can never match its own background.
                        className={cn(
                          'flex h-7.5 min-w-[34px] items-center justify-center rounded-full px-2.5 transition-colors duration-150',
                          canvasMode === mode
                            ? 'bg-foreground text-background shadow-xs'
                            : 'text-foreground-light hover:bg-surface-200 hover:text-foreground'
                        )}
                      >
                        <Icon size={15} />
                      </button>
                    ))}
                  </div>
                </div>

                {/* Viewport Area: Both views are absolute positioned inside the exact same frame */}
                <div className="relative flex-1 w-full min-h-[280px] overflow-hidden">
                  {/* Diagram / Workflow Node View (Draggable Canvas) */}
                  <div
                    className={cn(
                      'absolute inset-0 transition-opacity duration-200',
                      canvasMode === 'node'
                        ? 'opacity-100 pointer-events-auto z-10'
                        : 'opacity-0 pointer-events-none z-0'
                    )}
                    aria-hidden={canvasMode !== 'node'}
                    inert={canvasMode !== 'node'}
                  >
                    <InfrastructureDiagramCanvas
                      projectRef={projectRef ?? 'default'}
                      // The last numbers of a server that is out of contact are not today's
                      serverResources={
                        outOfContact && serverResources
                          ? { host: serverResources.host, server: serverResources.server }
                          : serverResources
                      }
                      isLoading={isLoadingResources}
                      copies={drawnCopies}
                    />
                  </div>

                  {/* Globe View: only the servers that exist, placed where their operator says they are */}
                  <div
                    className={cn(
                      'absolute inset-0 w-full h-full transition-opacity duration-200',
                      canvasMode === 'map'
                        ? 'opacity-100 pointer-events-auto z-10'
                        : 'opacity-0 pointer-events-none z-0'
                    )}
                    aria-hidden={canvasMode !== 'map'}
                    inert={canvasMode !== 'map'}
                  >
                    {globeOpened && (
                      <ServerGlobe
                        active={canvasMode === 'map'}
                        onSaveLocation={(place) => changeServerLocation(place)}
                        onRemoveLocation={
                          serverResources?.host?.locationSource === 'dashboard'
                            ? () => changeServerLocation(null)
                            : undefined
                        }
                        placeSource={
                          serverResources?.host?.locationSource === 'detected' ||
                          serverResources?.host?.locationSource === 'approximate'
                            ? serverResources.host.locationSource
                            : undefined
                        }
                        placeFoundVia={serverResources?.host?.locationDetectedVia}
                        servers={serverResources?.servers ?? NO_SERVERS}
                      />
                    )}
                  </div>
                </div>

                {/* Permanent Consistent Footer Strip (Identical height & padding in both modes) */}
                <div className="flex justify-between items-center gap-3 text-[11px] text-foreground-lighter px-4 sm:px-5 py-3 border-t border-default/40 bg-surface-100/60 backdrop-blur-xs z-10 flex-shrink-0">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        outOfContact ? 'bg-destructive' : 'bg-emerald-500 animate-pulse'
                      )}
                    />
                    {joinedServer ? (
                      <span className="truncate">
                        {outOfContact
                          ? `${joinedServer.name} is out of contact`
                          : `Runs on ${joinedServer.name}, a joined server`}
                      </span>
                    ) : (
                      <>
                        {/* The short name on a phone, so the line never wraps */}
                        <span className="truncate sm:hidden">
                          {IS_PHP_EDITION ? serverResources?.host?.platform : 'Dedicated runtime'}
                        </span>
                        <span className="hidden truncate sm:inline">
                          {IS_PHP_EDITION ? serverResources?.host?.platform : 'Socket Bare-Metal / Dedicated Runtime'}
                        </span>
                      </>
                    )}
                  </span>
                  <EditionLink
                    href={`/project/${projectRef}/infrastructure`}
                    className="shrink-0 whitespace-nowrap hover:text-foreground text-brand transition-colors"
                  >
                    Manage server &rarr;
                  </EditionLink>
                </div>
              </div>
            </div>

            {/* Request Telemetry Bar */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
              <div className="flex items-center gap-5 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <span className="grid grid-cols-2 gap-0.5 p-0.5">
                    <span className="h-1 w-1 rounded-full bg-foreground-lighter" />
                    <span className="h-1 w-1 rounded-full bg-foreground-lighter" />
                    <span className="h-1 w-1 rounded-full bg-foreground-lighter" />
                    <span className="h-1 w-1 rounded-full bg-foreground-lighter" />
                  </span>
                  <span className="tabular-nums font-semibold">
                    {requestSummary.totalRequests} Total Requests
                  </span>
                </div>
                <div className="text-sm text-foreground-light tabular-nums">
                  {requestSummary.successRate} Success Rate
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-default bg-surface-100 text-xs text-foreground-light cursor-default">
                  <span>Last 60 minutes</span>
                </div>
              </div>
            </div>

            {/* 4 Core Pillars Grid (API GATEWAY, STORAGE, REALTIME, POSTGRES) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {/* 1. API GATEWAY */}
              <EditionLink
                href={`/project/${projectRef}/${IS_PHP_EDITION ? 'observability' : 'infrastructure'}`}
                className="rounded-xl border border-default bg-surface-100 p-4 shadow-sm hover:border-foreground-muted transition-all block group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-foreground-lighter tracking-wider uppercase">
                    API GATEWAY
                  </span>
                  <div className="flex items-center gap-2 text-[10px] text-foreground-lighter">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      WARNINGS {requestSummary.gateway.warnings}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
                      ERRORS {requestSummary.gateway.errors}
                    </span>
                  </div>
                </div>
                <div className="mt-3 text-2xl font-semibold text-foreground tracking-tight tabular-nums">
                  {requestSummary.gateway.requests}
                </div>
              </EditionLink>

              {/* 2. STORAGE */}
              <EditionLink
                href={`/project/${projectRef}/storage/files`}
                className="rounded-xl border border-default bg-surface-100 p-4 shadow-sm hover:border-foreground-muted transition-all block group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-foreground-lighter tracking-wider uppercase">
                    STORAGE
                  </span>
                  <div className="flex items-center gap-2 text-[10px] text-foreground-lighter">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      WARNINGS {requestSummary.storage.warnings}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
                      ERRORS {requestSummary.storage.errors}
                    </span>
                  </div>
                </div>
                <div className="mt-3 text-2xl font-semibold text-foreground tracking-tight tabular-nums">
                  {requestSummary.storage.requests}
                </div>
              </EditionLink>

              {/* 3. REALTIME */}
              <EditionLink
                href={`/project/${projectRef}/realtime/inspector`}
                className="rounded-xl border border-default bg-surface-100 p-4 shadow-sm hover:border-foreground-muted transition-all block group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-foreground-lighter tracking-wider uppercase">
                    REALTIME
                  </span>
                  <div className="flex items-center gap-2 text-[10px] text-foreground-lighter">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      WARNINGS {requestSummary.realtime.warnings}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
                      ERRORS {requestSummary.realtime.errors}
                    </span>
                  </div>
                </div>
                <div className="mt-3 text-2xl font-semibold text-foreground tracking-tight tabular-nums">
                  {requestSummary.realtime.requests}
                </div>
              </EditionLink>

              {/* 4. POSTGRES */}
              <EditionLink
                href={`/project/${projectRef}/editor`}
                className="rounded-xl border border-default bg-surface-100 p-4 shadow-sm hover:border-foreground-muted transition-all block group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-foreground-lighter tracking-wider uppercase">
                    POSTGRES
                  </span>
                  <div className="flex items-center gap-2 text-[10px] text-foreground-lighter">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      WARNINGS {requestSummary.dataApi.warnings}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-destructive" />
                      ERRORS {requestSummary.dataApi.errors}
                    </span>
                  </div>
                </div>
                <div className="mt-3 text-2xl font-semibold text-foreground tracking-tight tabular-nums">
                  {serverResources?.database?.activeConnections ?? 0}
                </div>
              </EditionLink>
            </div>

            {/* Powabase AI Observability Stats */}
            {!IS_PHP_EDITION && (
              <div className="border-t border-default/70 pt-8 mt-2">
                <OverviewStats projectRef={projectRef ?? 'default'} />
              </div>
            )}

            {/* Client Libraries */}
            <div className="border-t border-default/70 pt-8">
              <div className="space-y-4">
                <div>
                  <h2 className="text-base font-medium text-foreground m-0">Client libraries</h2>
                  <p className="text-xs text-foreground-light m-0 mt-1">
                    Connect and integrate with your Socket backend across any programming language or framework.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 pt-2">
                  {(clientLibraries ?? []).map((lib: any) => (
                    <ClientLibrary key={lib.language} {...lib} />
                  ))}
                </div>
              </div>
            </div>

            {/* Example Projects */}
            <div className="border-t border-default/70 pt-8">
              <div className="space-y-4">
                <div>
                  <h2 className="text-base font-medium text-foreground m-0">Example projects</h2>
                  <p className="text-xs text-foreground-light m-0 mt-1">
                    Kickstart your application with production-ready full-stack templates.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 pt-2">
                  {EXAMPLE_PROJECTS.slice(0, 6).map((project) => (
                    <a
                      key={project.title}
                      href={project.url}
                      target="_blank"
                      rel="noreferrer"
                      className="rounded-xl border border-default bg-surface-100 p-4 shadow-sm hover:border-foreground-muted transition-all block group"
                    >
                      <div className="flex items-center justify-between">
                        <Badge variant="outline" className="text-[10px] uppercase font-mono">
                          {project.framework}
                        </Badge>
                        <span className="text-xs text-foreground-lighter group-hover:text-foreground transition-colors">
                          &rarr;
                        </span>
                      </div>
                      <h4 className="text-sm font-semibold text-foreground mt-2.5 mb-1">
                        {project.title}
                      </h4>
                      <p className="text-xs text-foreground-light line-clamp-2 m-0">
                        {project.description}
                      </p>
                    </a>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </ScaffoldSection>
      </ScaffoldContainer>
    </div>
  )
}

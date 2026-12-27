import { useParams } from 'common'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, Layers, Pause, Play, RefreshCw, Sparkles } from 'lucide-react'
import { Fragment, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  cn,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import AlertError from '@/components/ui/AlertError'
import type { NextPageWithLayout } from '@/types'

interface SessionItem {
  pid: number
  state: string
  query: string
  applicationName: string
  username: string
  duration: string
  blockedBy: number | null
  startedAt: string
  queryStartedAt: string | null
  stoppable: boolean
}

type StopRequest = { how: 'query' | 'session'; session: SessionItem }

interface ConnectionsData {
  connections: {
    total: number
    max: number
    active: number
    idle: number
    idleInTransaction: number
    blocked: number
    topBlocker: string
    longestRunning: string
  }
  sessions: SessionItem[]
}

const DatabaseConnectionsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const projectRef = typeof ref === 'string' ? ref : ref?.[0] || 'default'

  const [isPaused, setIsPaused] = useState(false)
  const [selectedState, setSelectedState] = useState<string>('All')
  const [selectedRole, setSelectedRole] = useState<string>('All')
  const [onlyRootBlockers, setOnlyRootBlockers] = useState(false)
  const [showSummary, setShowSummary] = useState(false)
  const [openPid, setOpenPid] = useState<number>()
  const [asking, setAsking] = useState<StopRequest>()

  const { data, error, isError, isLoading, refetch, isFetching } = useQuery<ConnectionsData>({
    queryKey: ['database-connections-stats', projectRef],
    queryFn: async () => {
      const res = await fetch(
        `/api/platform/database/${projectRef}/observability-stats?section=connections`
      )
      if (!res.ok) throw new Error('Failed to fetch connection stats')
      return res.json()
    },
    refetchInterval: isPaused ? false : 5000,
  })

  const { mutate: stop, isPending: isStopping } = useMutation<unknown, Error, StopRequest>({
    mutationFn: async ({ how, session }) => {
      const { pid, startedAt, queryStartedAt } = session
      const res = await fetch(`/api/platform/database/${projectRef}/stop-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ how, pid, startedAt, queryStartedAt }),
      })
      const answer = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(answer.message ?? 'The session could not be stopped')
      return answer
    },
    onSuccess: (_, { how, session }) => {
      toast.success(
        how === 'query'
          ? `Stopped the query of session ${session.pid}`
          : `Closed session ${session.pid}`
      )
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      setAsking(undefined)
      refetch()
    },
  })

  const stats = data?.connections || {
    total: 0,
    max: 0,
    active: 0,
    idle: 0,
    idleInTransaction: 0,
    blocked: 0,
    topBlocker: '-',
    longestRunning: '-',
  }

  const rawSessions = data?.sessions || []
  const blockers = new Set(rawSessions.map((s) => s.blockedBy))
  const roles = [...new Set(rawSessions.map((s) => s.username).filter(Boolean))].sort()
  const filteredSessions = rawSessions.filter((s) => {
    if (selectedState !== 'All' && s.state.toLowerCase() !== selectedState.toLowerCase()) {
      return false
    }
    if (selectedRole !== 'All' && s.username.toLowerCase() !== selectedRole.toLowerCase()) {
      return false
    }
    // They hold up others and wait for nobody themselves
    if (onlyRootBlockers && (s.blockedBy || !blockers.has(s.pid))) {
      return false
    }
    return true
  })

  const poolUsagePct = stats.max > 0 ? Math.round((stats.total / stats.max) * 100) : 0

  return (
    <div className="flex flex-col grow gap-6 px-5 py-6 mx-auto w-full max-w-7xl">
      {isError && (
        <AlertError
          error={{ message: error.message }}
          subject="Failed to retrieve the database connections"
        />
      )}

      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <h1 className="heading-title m-0">
            Database Connections
          </h1>
          <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-500 text-xs font-mono">
            <span
              className={cn('w-2 h-2 rounded-full bg-emerald-500', !isPaused && 'animate-pulse')}
            />
            {isPaused ? 'PAUSED' : 'LIVE'}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="default"
            size="tiny"
            icon={isPaused ? <Play size={12} /> : <Pause size={12} />}
            onClick={() => setIsPaused(!isPaused)}
          >
            {isPaused ? 'Resume' : 'Pause'}
          </Button>
          <Button
            type="default"
            size="tiny"
            icon={<Sparkles size={12} className="text-brand-500" />}
            onClick={() => setShowSummary((prev) => !prev)}
          >
            {showSummary ? 'Hide summary' : 'Summarize activity'}
          </Button>
          <Button
            type="default"
            size="tiny"
            icon={<RefreshCw size={12} className={cn(isFetching && 'animate-spin')} />}
            onClick={() => refetch()}
          />
        </div>
      </div>

      {/* Activity Summary Callout */}
      {showSummary && (
        <div className="bg-surface-100 rounded-md border border-default p-4 text-xs text-foreground-light flex items-start justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Sparkles size={14} className="text-brand-500 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-medium text-foreground m-0">Connection Pool Activity Summary</p>
              <p className="m-0">
                Using{' '}
                <span className="font-mono text-foreground">
                  {stats.total}/{stats.max}
                </span>{' '}
                connections ({poolUsagePct}% capacity):{' '}
                <span className="font-mono text-emerald-500">{stats.active} active</span>,{' '}
                <span className="font-mono text-foreground">{stats.idle} idle</span>,{' '}
                <span className="font-mono text-foreground">
                  {stats.idleInTransaction} idle in transaction
                </span>
                , and <span className="font-mono text-foreground">{stats.blocked} blocked</span>.{' '}
                {stats.blocked === 0 && poolUsagePct < 75
                  ? 'Connection health is nominal with no lock contention detected.'
                  : 'Monitor connection usage or long-running transactions closely.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowSummary(false)}
            className="text-foreground-lighter hover:text-foreground text-xs shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 2. Overview Section */}
      <div>
        <h2 className="text-xs font-semibold text-foreground-lighter uppercase tracking-wider mb-3">
          Overview
        </h2>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Connections
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1">
              {stats.total}/{stats.max}
            </div>
          </div>

          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Active queries
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1 text-emerald-500">
              {stats.active}
            </div>
          </div>

          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Idle in transaction
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1">
              {stats.idleInTransaction}
            </div>
          </div>

          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Blocked queries
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1">
              {stats.blocked}
            </div>
          </div>

          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Top blocker
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1">
              {stats.topBlocker}
            </div>
          </div>

          <div className="bg-surface-100 rounded-md border border-default p-4 shadow-xs">
            <div className="text-[11px] text-foreground-lighter uppercase font-medium">
              Longest running
            </div>
            <div className="text-2xl font-semibold text-foreground font-mono mt-1">
              {stats.longestRunning}
            </div>
          </div>
        </div>
      </div>

      {/* 3. Sessions Section */}
      <div>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
          <h2 className="text-xs font-semibold text-foreground-lighter uppercase tracking-wider m-0">
            Sessions
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            {/* State filter */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-default rounded-md bg-surface-100 hover:bg-surface-200 text-foreground"
                >
                  <span className="text-foreground-lighter">State:</span>
                  <span className="capitalize">{selectedState}</span>
                  <ChevronDown size={12} className="text-foreground-lighter" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-36">
                {['All', 'Active', 'Idle', 'Idle in transaction'].map((st) => (
                  <DropdownMenuItem key={st} onClick={() => setSelectedState(st)}>
                    {st}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Roles filter */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-default rounded-md bg-surface-100 hover:bg-surface-200 text-foreground"
                >
                  <span className="text-foreground-lighter">Roles:</span>
                  <span>{selectedRole === 'All' ? `All (${roles.length})` : selectedRole}</span>
                  <ChevronDown size={12} className="text-foreground-lighter" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-40">
                {['All', ...roles].map((role) => (
                  <DropdownMenuItem key={role} onClick={() => setSelectedRole(role)}>
                    {role === 'All' ? `All (${roles.length})` : role}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Root blockers checkbox */}
            <button
              type="button"
              role="checkbox"
              aria-checked={onlyRootBlockers}
              onClick={() => setOnlyRootBlockers((prev) => !prev)}
              className="inline-flex items-center gap-2 text-xs text-foreground-lighter hover:text-foreground cursor-pointer select-none pl-2"
            >
              <span
                className={cn(
                  'w-4 h-4 rounded border flex items-center justify-center transition-colors',
                  onlyRootBlockers
                    ? 'bg-brand-500 border-brand-500 text-white'
                    : 'bg-surface-100 border-strong text-transparent'
                )}
              >
                <Check size={11} strokeWidth={3} />
              </span>
              <span>Root blockers</span>
            </button>
          </div>
        </div>

        {/* Sessions Table Container */}
        <div className="bg-surface-100 rounded-md border border-default shadow-xs overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-xs">
            <thead className="bg-surface-200/60 border-b border-default text-foreground-lighter font-medium">
              <tr>
                <th className="py-2.5 px-4 font-normal w-28">STATE</th>
                <th className="py-2.5 px-4 font-normal">QUERY · SESSION</th>
                <th className="py-2.5 px-4 font-normal w-28">DURATION</th>
                <th className="py-2.5 px-4 font-normal w-28">BLOCKED BY</th>
                <th className="py-2.5 px-4 font-normal w-48">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-default font-mono">
              {filteredSessions.length > 0 ? (
                filteredSessions.map((session) => (
                  <Fragment key={session.pid}>
                    <tr className="hover:bg-surface-200/40 transition-colors">
                      <td className="py-2.5 px-4">
                        <span
                          className={cn(
                            'inline-flex px-1.5 py-0.5 rounded text-[10px] font-sans font-medium uppercase',
                            session.state === 'active'
                              ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                              : 'bg-surface-300 text-foreground-lighter'
                          )}
                        >
                          {session.state}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-foreground max-w-md">
                        <button
                          type="button"
                          className="block w-full text-left"
                          aria-expanded={openPid === session.pid}
                          onClick={() =>
                            setOpenPid(openPid === session.pid ? undefined : session.pid)
                          }
                        >
                          <span className="block font-mono text-xs truncate">
                            {session.query || 'No query yet'}
                          </span>
                          <span className="block text-[11px] text-foreground-lighter font-sans">
                            PID: {session.pid} · User: {session.username || 'unknown'}
                            {session.applicationName && ` · App: ${session.applicationName}`}
                          </span>
                        </button>
                      </td>
                      <td className="py-2.5 px-4 text-foreground-light">{session.duration}</td>
                      <td className="py-2.5 px-4 text-foreground-lighter">
                        {session.blockedBy ? (
                          <button
                            type="button"
                            className="text-warning underline underline-offset-2"
                            onClick={() => {
                              setSelectedState('All')
                              setSelectedRole('All')
                              setOnlyRootBlockers(false)
                              setOpenPid(session.blockedBy ?? undefined)
                            }}
                          >
                            PID {session.blockedBy}
                          </button>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="py-2.5 px-4 font-sans">
                        {session.stoppable ? (
                          <div className="flex justify-end gap-1.5">
                            {session.state === 'active' && (
                              <Button
                                type="default"
                                size="tiny"
                                onClick={() => setAsking({ how: 'query', session })}
                              >
                                Stop query
                              </Button>
                            )}
                            <Button
                              type="default"
                              size="tiny"
                              onClick={() => setAsking({ how: 'session', session })}
                            >
                              Close
                            </Button>
                          </div>
                        ) : (
                          <p className="m-0 text-right text-foreground-lighter">Used by Socket</p>
                        )}
                      </td>
                    </tr>
                    {openPid === session.pid && (
                      <tr>
                        <td colSpan={5} className="px-4 pb-3">
                          <pre className="m-0 max-h-72 overflow-auto whitespace-pre-wrap rounded border border-default bg-surface-200 p-3 text-xs text-foreground">
                            {session.query || 'No query yet'}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))
              ) : (
                <tr>
                  <td colSpan={5} className="py-16 text-center">
                    <div className="flex flex-col items-center justify-center text-foreground-lighter">
                      <div className="w-10 h-10 rounded-full bg-surface-200 flex items-center justify-center mb-3">
                        <Layers size={18} className="text-foreground-lighter" />
                      </div>
                      <p className="text-sm font-medium text-foreground m-0">
                        {isLoading ? 'Asking the database' : 'No sessions match'}
                      </p>
                      {!isLoading && (
                        <p className="text-xs text-foreground-lighter mt-1 max-w-sm m-0">
                          {rawSessions.length > 0
                            ? 'Choose another state or role to see the other sessions.'
                            : 'Nothing is connected to this database right now.'}
                        </p>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ConfirmationModal
        visible={asking !== undefined}
        loading={isStopping}
        variant="warning"
        title={asking?.how === 'query' ? 'Stop this query?' : 'Close this session?'}
        confirmLabel={asking?.how === 'query' ? 'Stop query' : 'Close session'}
        confirmLabelLoading="Stopping"
        onCancel={() => setAsking(undefined)}
        onConfirm={() => asking && stop(asking)}
      >
        <p className="text-sm text-foreground-light">
          {asking?.how === 'query'
            ? 'The query ends with an error in the app that sent it. The session stays open.'
            : 'The connection is cut, and the changes of a transaction that was not finished are undone. Most apps connect again by themselves.'}
        </p>
        <p className="mt-2 truncate font-mono text-xs text-foreground-lighter">
          PID {asking?.session.pid} · {asking?.session.username} · {asking?.session.query}
        </p>
      </ConfirmationModal>
    </div>
  )
}

DatabaseConnectionsPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Database Connections">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default DatabaseConnectionsPage

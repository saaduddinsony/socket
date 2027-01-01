import type { SafeSqlFragment } from '@supabase/pg-meta/src/pg-format'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { executeSql } from '@/data/sql/execute-sql-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import {
  parseReplayMessages,
  parseReplayPolicies,
  parseReplayState,
  parseReplayTopics,
  parseReplayTotals,
  replayMessagesSql,
  replayPoliciesSql,
  replayStateSql,
  replayTopicsSql,
  replayTotalsSql,
} from '@/lib/realtime/replay'

const REFRESH_MS = 30_000

export const replayKeys = {
  all: (ref: string | undefined) => ['projects', ref, 'realtime-replay'] as const,
  state: (ref: string | undefined) => [...replayKeys.all(ref), 'state'] as const,
  totals: (ref: string | undefined) => [...replayKeys.all(ref), 'totals'] as const,
  topics: (ref: string | undefined) => [...replayKeys.all(ref), 'topics'] as const,
  policies: (ref: string | undefined) => [...replayKeys.all(ref), 'policies'] as const,
  messages: (ref: string | undefined, topic: string | undefined) =>
    [...replayKeys.all(ref), 'messages', topic] as const,
}

type Target = { projectRef?: string; connectionString?: string | null }

/** Runs SQL in a project's own database. */
async function runSql(
  { projectRef, connectionString }: Target,
  sql: SafeSqlFragment,
  signal?: AbortSignal
) {
  const { result } = await executeSql({ projectRef, connectionString, sql }, signal)
  return result as unknown
}

/** The selected project, as the SQL calls need it. */
function useTarget(): Target {
  const { data: project } = useSelectedProjectQuery()
  return {
    projectRef: project?.ref,
    connectionString: project?.connectionString,
  }
}

export function useReplayState() {
  const { projectRef, connectionString } = useTarget()
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the connection string doesn't change the result of the query
  return useQuery({
    queryKey: replayKeys.state(projectRef),
    queryFn: async ({ signal }) =>
      parseReplayState(await runSql({ projectRef, connectionString }, replayStateSql(), signal)),
    enabled: !!projectRef,
    refetchInterval: REFRESH_MS,
  })
}

export function useReplayTotals(enabled: boolean) {
  const { projectRef, connectionString } = useTarget()
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the connection string doesn't change the result of the query
  return useQuery({
    queryKey: replayKeys.totals(projectRef),
    queryFn: async ({ signal }) =>
      parseReplayTotals(await runSql({ projectRef, connectionString }, replayTotalsSql(), signal)),
    enabled: !!projectRef && enabled,
    refetchInterval: REFRESH_MS,
  })
}

export function useReplayTopics(enabled: boolean) {
  const { projectRef, connectionString } = useTarget()
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the connection string doesn't change the result of the query
  return useQuery({
    queryKey: replayKeys.topics(projectRef),
    queryFn: async ({ signal }) =>
      parseReplayTopics(await runSql({ projectRef, connectionString }, replayTopicsSql(), signal)),
    enabled: !!projectRef && enabled,
    refetchInterval: REFRESH_MS,
  })
}

export function useReplayPolicies(enabled: boolean) {
  const { projectRef, connectionString } = useTarget()
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the connection string doesn't change the result of the query
  return useQuery({
    queryKey: replayKeys.policies(projectRef),
    queryFn: async ({ signal }) =>
      parseReplayPolicies(
        await runSql({ projectRef, connectionString }, replayPoliciesSql(), signal)
      ),
    enabled: !!projectRef && enabled,
  })
}

export function useReplayMessages(topic: string | undefined) {
  const { projectRef, connectionString } = useTarget()
  // eslint-disable-next-line @tanstack/query/exhaustive-deps -- the connection string doesn't change the result of the query
  return useQuery({
    queryKey: replayKeys.messages(projectRef, topic),
    queryFn: async ({ signal }) =>
      parseReplayMessages(
        await runSql({ projectRef, connectionString }, replayMessagesSql(topic ?? ''), signal)
      ),
    enabled: !!projectRef && !!topic,
  })
}

/** Runs one change, says what happened, and reads the page's data again. */
export function useReplayChange() {
  const target = useTarget()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ sql }: { sql: SafeSqlFragment; done: string }) => runSql(target, sql),
    onSuccess: async (_result, { done }) => {
      toast.success(done)
      await queryClient.invalidateQueries({
        queryKey: replayKeys.all(target.projectRef),
      })
    },
    onError: (error: Error) => {
      toast.error(error.message || 'The change was not saved')
    },
  })
}

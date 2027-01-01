import { useQuery } from '@tanstack/react-query'
import { useParams } from 'common'

import { workflowKeys } from './keys'
import { useSessionAccessTokenQuery } from '@/data/auth/session-access-token-query'
import { hasAiAuth } from '@/lib/ai-api'
import { workflowsApi } from '@/lib/ai-api/workflows-api'

/** Approvals waiting for an answer in this project. Polls so the list stays current. */
export function usePendingApprovalsQuery(options?: { refetchInterval?: number | false }) {
  const { ref } = useParams()
  const { data: token } = useSessionAccessTokenQuery()

  return useQuery({
    queryKey: workflowKeys.pendingApprovals(ref),
    queryFn: async () => {
      if (!hasAiAuth(token) || !ref) throw new Error('Missing authentication or project ref')
      return workflowsApi.pendingApprovals(token!, ref)
    },
    enabled: hasAiAuth(token) && !!ref,
    refetchInterval: options?.refetchInterval ?? 15_000,
    refetchOnWindowFocus: true,
  })
}

/** State of one (possibly waiting) execution, with its pending approval if any. */
export function useExecutionStateQuery(
  workflowId: string,
  executionId: string,
  options?: { refetchInterval?: number | false; enabled?: boolean }
) {
  const { ref } = useParams()
  const { data: token } = useSessionAccessTokenQuery()

  return useQuery({
    queryKey: workflowKeys.executionState(ref, executionId),
    queryFn: async () => {
      if (!hasAiAuth(token) || !ref) throw new Error('Missing authentication or project ref')
      return workflowsApi.executionState(token!, ref, workflowId, executionId)
    },
    enabled:
      (options?.enabled ?? true) &&
      hasAiAuth(token) &&
      !!ref &&
      !!workflowId &&
      !!executionId,
    refetchInterval: options?.refetchInterval ?? false,
  })
}

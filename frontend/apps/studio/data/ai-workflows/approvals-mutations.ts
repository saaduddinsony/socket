import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'

import { workflowKeys } from './keys'
import { useSessionAccessTokenQuery } from '@/data/auth/session-access-token-query'
import { hasAiAuth } from '@/lib/ai-api'
import { workflowsApi } from '@/lib/ai-api/workflows-api'

export function useDecideApprovalMutation() {
  const { ref } = useParams()
  const { data: token } = useSessionAccessTokenQuery()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (args: {
      workflowId: string
      executionId: string
      approvalId: string
      decision: 'approve' | 'deny'
      reason?: string
    }) => {
      if (!hasAiAuth(token) || !ref) throw new Error('Missing authentication or project ref')
      return workflowsApi.decideApproval(token!, ref, args)
    },
    onSuccess: (_data, args) => {
      queryClient.invalidateQueries({ queryKey: workflowKeys.pendingApprovals(ref) })
      queryClient.invalidateQueries({
        queryKey: workflowKeys.executionState(ref, args.executionId),
      })
      queryClient.invalidateQueries({
        queryKey: workflowKeys.executions(ref, args.workflowId),
      })
    },
  })
}

export function useCancelApprovalMutation() {
  const { ref } = useParams()
  const { data: token } = useSessionAccessTokenQuery()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (args: { workflowId: string; executionId: string }) => {
      if (!hasAiAuth(token) || !ref) throw new Error('Missing authentication or project ref')
      return workflowsApi.cancelApproval(token!, ref, args.workflowId, args.executionId)
    },
    onSuccess: (_data, args) => {
      queryClient.invalidateQueries({ queryKey: workflowKeys.pendingApprovals(ref) })
      queryClient.invalidateQueries({
        queryKey: workflowKeys.executionState(ref, args.executionId),
      })
    },
  })
}

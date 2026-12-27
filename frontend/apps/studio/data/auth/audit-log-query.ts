import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'

import { authKeys } from './keys'
import type { AuditLogEntry } from '@/lib/api/self-hosted/auth-audit-log'
import { BASE_PATH } from '@/lib/constants'
import type { ResponseError } from '@/types'

type AuditLogPage = { entries: AuditLogEntry[]; more: boolean }
type Filter = { action: string; hideRefreshes: boolean; search: string }

export const useAuditLogQuery = (projectRef: string | undefined, filter: Filter) =>
  useInfiniteQuery({
    queryKey: authKeys.auditLog(projectRef, filter),
    enabled: !!projectRef,
    placeholderData: keepPreviousData,
    initialPageParam: undefined as AuditLogEntry | undefined,
    getNextPageParam: (page: AuditLogPage) => (page.more ? page.entries.at(-1) : undefined),
    queryFn: async ({ pageParam, signal }) => {
      const query = new URLSearchParams()
      if (filter.action) query.set('action', filter.action)
      if (filter.hideRefreshes) query.set('refreshes', 'hide')
      if (filter.search) query.set('search', filter.search)
      if (pageParam) {
        query.set('before_at', pageParam.at)
        query.set('before_id', pageParam.id)
      }
      const response = await fetch(
        `${BASE_PATH}/api/platform/auth/${projectRef}/audit-log?${query}`,
        { signal }
      )
      const answer = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw { message: answer.message ?? 'The log could not be read' } as ResponseError
      }
      return answer as AuditLogPage
    },
  })

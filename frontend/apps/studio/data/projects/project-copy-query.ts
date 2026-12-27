import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { projectKeys } from './keys'
import { useInvalidateProjectsInfiniteQuery } from './org-projects-infinite-query'
import { fetchHandler } from '@/data/fetchers'
import type { ProjectCopy } from '@/lib/api/self-hosted/project-copy'
import { BASE_PATH } from '@/lib/constants'

export type { ProjectCopy }
type CopyStatus = { problem: string | null; copy: ProjectCopy | null }

const urlOf = (projectRef: string) =>
  `${BASE_PATH}/api/platform/projects/${encodeURIComponent(projectRef)}/copy`

const keyOf = (projectRef: string | undefined) => [...projectKeys.detail(projectRef), 'copy']

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchHandler(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.message ?? 'Socket did not answer. Try again.')
  return body
}

/** Self-hosted: whether a project can be copied, and how far the newest copy of it is. */
export const useProjectCopyQuery = (projectRef?: string) =>
  useQuery<CopyStatus, Error>({
    queryKey: keyOf(projectRef),
    queryFn: ({ signal }) => send(urlOf(projectRef!), { signal }),
    enabled: !!projectRef,
    refetchInterval: (query) => (query.state.data?.copy?.state === 'running' ? 3000 : false),
  })

export const useProjectCopyMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  const { invalidateProjectsQuery } = useInvalidateProjectsInfiniteQuery()
  return useMutation<
    { copy: ProjectCopy },
    Error,
    { name: string; organizationSlug?: string }
  >({
    mutationFn: ({ name, organizationSlug }) =>
      send(urlOf(projectRef!), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, organization_slug: organizationSlug }),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: keyOf(projectRef) }),
        invalidateProjectsQuery(),
      ])
    },
  })
}

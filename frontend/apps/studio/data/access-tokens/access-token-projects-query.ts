import { useQuery } from '@tanstack/react-query'

import { accessTokenKeys } from './keys'
import { constructHeaders, fetchHandler } from '@/data/fetchers'
import { BASE_PATH } from '@/lib/constants'
import type { ResponseError } from '@/types'

export type AccessTokenProject = { ref: string; name: string }

/** The projects of this server that an access token can be limited to. */
export async function getAccessTokenProjects(signal?: AbortSignal): Promise<AccessTokenProject[]> {
  const headers = await constructHeaders({ 'Content-Type': 'application/json' })
  const response = await fetchHandler(`${BASE_PATH}/api/platform/profile/access-tokens/projects`, {
    headers,
    signal,
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body?.message ?? 'Failed to list projects')
  return body
}

export const useAccessTokenProjectsQuery = ({ enabled = true }: { enabled?: boolean } = {}) =>
  useQuery<AccessTokenProject[], ResponseError>({
    queryKey: [...accessTokenKeys.list(), 'projects'],
    queryFn: ({ signal }) => getAccessTokenProjects(signal),
    enabled,
  })

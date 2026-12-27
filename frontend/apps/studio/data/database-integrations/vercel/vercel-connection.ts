import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { requestJson } from '../read-json'
import type { VercelState } from '@/lib/api/self-hosted/integrations/vercel'
import { BASE_PATH } from '@/lib/constants'

const addressOf = (projectRef: string, query = '') =>
  `${BASE_PATH}/api/platform/projects/${projectRef}/integrations/vercel${query}`

const vercelKeys = {
  state: (projectRef?: string) => ['projects', projectRef, 'vercel'] as const,
  projects: (projectRef?: string, search?: string) =>
    ['projects', projectRef, 'vercel', 'projects', search] as const,
}

export type VercelTeam = { id: string; name: string | null; slug: string }
export type VercelProject = { id: string; name: string; framework: string | null }

/** The names Vercel already has from somebody else. The page asks before it replaces them. */
export type VercelError = Error & { status?: number; body?: { variables?: string[] } }

export const useVercelStateQuery = (projectRef?: string) =>
  useQuery<VercelState, VercelError>({
    queryKey: vercelKeys.state(projectRef),
    queryFn: ({ signal }) => requestJson(addressOf(projectRef!), { signal }),
    enabled: !!projectRef,
    retry: false,
  })

export const useVercelProjectsQuery = (projectRef?: string, search = '', enabled = true) =>
  useQuery<VercelProject[], VercelError>({
    queryKey: vercelKeys.projects(projectRef, search),
    queryFn: ({ signal }) =>
      requestJson(addressOf(projectRef!, `?list=projects&search=${encodeURIComponent(search)}`), {
        signal,
      }),
    enabled: !!projectRef && enabled,
    retry: false,
  })

export const useVercelTeamsMutation = (projectRef?: string) =>
  useMutation<VercelTeam[], VercelError, { token: string }>({
    mutationFn: ({ token }) =>
      requestJson(addressOf(projectRef!), {
        method: 'POST',
        body: JSON.stringify({ action: 'teams', token }),
      }),
  })

export type VercelChange =
  | { action: 'connect'; token: string; teamId: string | null }
  | {
      action: 'send'
      projectId?: string
      targets?: string[]
      publicPrefix?: string
      replace?: boolean
    }
  | { action: 'disconnect'; remove: boolean }

export const useVercelChangeMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<VercelState, VercelError, VercelChange>({
    mutationFn: (change) =>
      change.action === 'disconnect'
        ? requestJson(addressOf(projectRef!, change.remove ? '?remove=true' : ''), {
            method: 'DELETE',
          })
        : requestJson(addressOf(projectRef!), { method: 'POST', body: JSON.stringify(change) }),
    onSuccess: (state) => queryClient.setQueryData(vercelKeys.state(projectRef), state),
    // Some of it may have gone through before it failed
    onError: () => queryClient.invalidateQueries({ queryKey: vercelKeys.state(projectRef) }),
  })
}

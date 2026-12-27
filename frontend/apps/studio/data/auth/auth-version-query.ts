import { useQuery } from '@tanstack/react-query'

import { BASE_PATH } from '@/lib/constants'

export type AuthVersion = { version: string | null; needed: string; newerSignIn: boolean }

/** Which version of the Auth service a project runs, and whether it has the newer sign-in options */
export const useAuthVersionQuery = (projectRef: string | undefined) =>
  useQuery({
    queryKey: ['projects', projectRef, 'auth', 'version'] as const,
    queryFn: async (): Promise<AuthVersion> => {
      const response = await fetch(`${BASE_PATH}/api/platform/auth/${projectRef}/version`)
      const body = await response.json().catch(() => null)
      if (!response.ok) throw new Error(body?.message ?? 'The request failed')
      return body as AuthVersion
    },
    enabled: !!projectRef,
    staleTime: 60 * 1000,
  })

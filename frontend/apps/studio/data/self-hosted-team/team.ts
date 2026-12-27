import { useQuery } from '@tanstack/react-query'

import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'

/** Calls one of Socket's own team routes and gives back its JSON, or throws its message. */
export async function teamFetch<T = any>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE_PATH}/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  const body = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new Error(
      body?.error?.message ?? body?.message ?? 'The server did not answer as expected'
    )
  }
  return body as T
}

export type SignedInPerson = {
  id: string
  email: string
  name: string
  username: string | null
  is_server_login: boolean
  two_step: boolean
  organizations: { id: number; slug: string; role_id: number; role_name: string }[]
}

export const selfHostedTeamKeys = {
  me: () => ['self-hosted', 'me'] as const,
  twoStep: () => ['self-hosted', 'two-step'] as const,
}

/** Who is signed in to this self-hosted dashboard, and their role in each organization. */
export const useSignedInPerson = () =>
  useQuery<SignedInPerson>({
    queryKey: selfHostedTeamKeys.me(),
    queryFn: () => teamFetch('/self-hosted/me'),
    enabled: !IS_PLATFORM,
    staleTime: 60 * 1000,
  })

/** The role of the signed-in person in an organization: 1 owner ... 4 read-only. */
export function useRoleIn(slug: string | undefined): number | undefined {
  const { data } = useSignedInPerson()
  return data?.organizations.find((organization) => organization.slug === slug)?.role_id
}

/** Whether an action of the dashboard's permission checks only looks at things. */
export const isReadAction = (action: string) =>
  /(^|:)read(:select)?$/i.test(action) && !/secret/i.test(action)

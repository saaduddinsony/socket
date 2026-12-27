import { IS_PLATFORM } from 'common'

import { useProjectApiUrl } from './project-endpoint-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/**
 * Where Google, GitHub and the others send people back to after they signed in.
 *
 * The Auth service of a self-hosted project gives out the address with the ID that never
 * changes, so that a renamed project keeps its sign-ins. Showing the renamed address here
 * would make the provider refuse it: both have to be the same letter for letter.
 */
export function authCallbackUrl(
  endpoint: string | undefined,
  project: { ref: string; internal_ref?: string } | undefined
): string | undefined {
  if (!endpoint) return undefined
  const internal = project?.internal_ref
  const address =
    internal && internal !== project.ref && endpoint.endsWith(`/projects/${project.ref}`)
      ? `${endpoint.slice(0, -project.ref.length)}${internal}`
      : endpoint
  return `${address}/auth/v1/callback`
}

export const useAuthCallbackUrl = ({ projectRef }: { projectRef?: string }) => {
  const { data: endpoint } = useProjectApiUrl({ projectRef })
  const { data: project } = useSelectedProjectQuery()
  return authCallbackUrl(
    endpoint,
    IS_PLATFORM ? undefined : (project as { ref: string; internal_ref?: string } | undefined)
  )
}

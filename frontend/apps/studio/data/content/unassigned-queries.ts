import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { contentKeys } from './keys'
import { teamFetch, useSignedInPerson } from '@/data/self-hosted-team/team'
import type { UnassignedSnippet } from '@/lib/api/snippets.utils'

const address = (projectRef: string) =>
  `/platform/projects/${encodeURIComponent(projectRef)}/content/unassigned`

/** Saved queries that no project is known for. Only the owners of a server get an answer. */
export function useUnassignedQueries(projectRef: string | undefined) {
  const { data: person } = useSignedInPerson()
  const ownsServer =
    !!person &&
    (person.is_server_login ||
      person.organizations.some(
        (organization) => organization.id === 1 && organization.role_id === 1
      ))
  return useQuery({
    queryKey: contentKeys.unassigned(projectRef),
    queryFn: async ({ signal }) =>
      (await teamFetch<{ data: UnassignedSnippet[] }>(address(projectRef!), { signal })).data,
    enabled: !!projectRef && ownsServer,
    staleTime: 5 * 60 * 1000,
  })
}

export function useAssignQueries(projectRef: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) =>
      teamFetch<{ moved: number }>(address(projectRef!), {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    // The lists of saved queries are under the same key
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: contentKeys.allContentLists(projectRef) }),
  })
}

import { useIsLoggedIn, useParams } from 'common'

import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useProjectDetailQuery } from '@/data/projects/project-detail-query'
import { IS_PLATFORM } from '@/lib/constants'

const DEFAULT_ORGANIZATION_SLUG = 'default-org-slug'

export function useSelectedOrganizationQuery({ enabled = true } = {}) {
  const isLoggedIn = useIsLoggedIn()

  const { ref, slug } = useParams()
  const { data: selectedProject } = useProjectDetailQuery({ ref })

  return useOrganizationsQuery({
    enabled: isLoggedIn && enabled,
    select: (data) => {
      const selected = data.find((org) => {
        if (slug !== undefined) return org.slug === slug
        if (selectedProject !== undefined) return org.id === selectedProject.organization_id
        return undefined
      })
      if (selected || IS_PLATFORM || slug === undefined) return selected

      // Self-hosted: a slug an organization had before keeps leading to it
      const renamed = data.find((org) =>
        (org as { previous_slugs?: string[] }).previous_slugs?.includes(slug)
      )
      if (renamed || slug !== DEFAULT_ORGANIZATION_SLUG) return renamed

      // Old links keep using the slug every install starts with, also after the first
      // organization was given another one.
      return data.find((org) => org.id === 1)
    },
  })
}

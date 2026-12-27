import { useParams } from 'common'
import type { PropsWithChildren } from 'react'
import { Admonition } from 'ui-patterns/admonition'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { useAuthVersionQuery } from '@/data/auth/auth-version-query'

/**
 * Shows its content only on a project whose Auth service has the newer sign-in options.
 * A project with its own stack keeps the Auth version it was created with, so the
 * settings would save there and do nothing.
 */
export const NewerAuthGate = ({ feature, children }: PropsWithChildren<{ feature: string }>) => {
  const { ref: projectRef } = useParams()
  const { data, isPending, isError } = useAuthVersionQuery(projectRef)

  if (isPending) {
    return (
      <PageSection>
        <PageSectionContent>
          <GenericSkeletonLoader />
        </PageSectionContent>
      </PageSection>
    )
  }
  // If the question itself failed, the pages still say what went wrong when they load
  if (isError || data.newerSignIn) return <>{children}</>

  return (
    <PageSection>
      <PageSectionContent>
        <Admonition
          type="note"
          title={`${feature} need a newer Auth service on this project`}
          description={
            data.version
              ? `This project's Auth service is ${data.version}. ${feature} need v${data.needed} or newer. The default project gets it when Socket is updated. A project with its own services keeps the versions it was created with until its services are updated.`
              : `This project's Auth service did not answer, so Socket cannot tell whether it has ${feature.toLowerCase()}. Check that the project is running, then reload the page.`
          }
        />
      </PageSectionContent>
    </PageSection>
  )
}

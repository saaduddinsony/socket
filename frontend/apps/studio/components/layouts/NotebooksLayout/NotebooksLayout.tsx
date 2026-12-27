import type { PropsWithChildren } from 'react'

import { ProjectLayout } from '../ProjectLayout'
import { withAuth } from '@/hooks/misc/withAuth'

const NotebooksLayout = ({ children }: PropsWithChildren) => (
  <ProjectLayout product="Notebooks" browserTitle={{ section: 'Notebooks' }} isBlocking={false}>
    {children}
  </ProjectLayout>
)

export default withAuth(NotebooksLayout)

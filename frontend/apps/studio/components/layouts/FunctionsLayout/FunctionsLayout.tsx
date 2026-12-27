import { useRouter } from 'next/router'
import type { PropsWithChildren } from 'react'

import { ProjectLayout } from '../ProjectLayout'
import { functionsMenuPage, generateFunctionsMenu } from './FunctionsMenu.utils'
import { ProductMenu } from '@/components/ui/ProductMenu'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { withAuth } from '@/hooks/misc/withAuth'

/**
 * Menu-only component for the Functions section, for the desktop sidebar and the mobile
 * sheet submenu. It must not wrap ProjectLayout (see RealtimeLayout).
 */
export const FunctionsProductMenu = () => {
  const router = useRouter()
  const { data: project } = useSelectedProjectQuery()

  return (
    <ProductMenu
      page={functionsMenuPage(router.pathname)}
      menu={generateFunctionsMenu(project?.ref)}
    />
  )
}

export const FunctionsLayout = ({ title, children }: PropsWithChildren<{ title: string }>) => (
  <ProjectLayout
    product="Functions"
    browserTitle={{ section: title }}
    productMenu={<FunctionsProductMenu />}
  >
    {children}
  </ProjectLayout>
)

export default withAuth(FunctionsLayout)

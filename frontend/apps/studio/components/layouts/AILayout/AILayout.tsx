import { useRouter } from 'next/router'
import type { PropsWithChildren } from 'react'

import { ProjectLayout } from '../ProjectLayout'
import { useGenerateAIMenu } from './AILayout.utils'
import { ProductMenu } from '@/components/ui/ProductMenu'
import { withAuth } from '@/hooks/misc/withAuth'

/**
 * Menu-only component for the AI section. Used by the desktop layout and by the
 * mobile sheet submenu, so it must not wrap ProjectLayout.
 */
export const AIProductMenu = () => {
  const router = useRouter()
  const page = router.pathname.split('/')[3]
  const menu = useGenerateAIMenu()

  return <ProductMenu page={page} menu={menu} />
}

interface AILayoutProps {
  title: string
  /** Full-width pages (the workflow canvas) leave the section menu out. */
  hideMenu?: boolean
}

const AILayout = ({ title, hideMenu = false, children }: PropsWithChildren<AILayoutProps>) => {
  return (
    <ProjectLayout
      product="AI"
      browserTitle={{ section: title }}
      productMenu={hideMenu ? undefined : <AIProductMenu />}
      isBlocking={false}
    >
      {children}
    </ProjectLayout>
  )
}

export default withAuth(AILayout)

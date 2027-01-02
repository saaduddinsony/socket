import { BookOpen } from 'lucide-react'
import { Button } from 'ui'

import { getDocsLandingUrl, isUpstreamDocsUrl, UPSTREAM_DOCS_HINT } from '@/lib/constants/docs'

interface DocsButtonProps {
  /** The guide to open. Left out, the button opens Socket's own documentation. */
  href?: string
  abbrev?: boolean
  className?: string
}

export const DocsButton = ({ href, abbrev = true, className }: DocsButtonProps) => {
  const target = href || getDocsLandingUrl()

  return (
    <Button
      asChild
      type="default"
      className={className}
      icon={<BookOpen />}
      onClick={(e) => e.stopPropagation()}
    >
      <a
        target="_blank"
        rel="noopener noreferrer"
        href={target}
        title={isUpstreamDocsUrl(target) ? UPSTREAM_DOCS_HINT : undefined}
      >
        {abbrev ? 'Docs' : 'Documentation'}
      </a>
    </Button>
  )
}

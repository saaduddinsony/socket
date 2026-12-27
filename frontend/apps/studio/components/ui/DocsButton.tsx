import { BookOpen } from 'lucide-react'
import { Button } from 'ui'

import { getDocsLandingUrl } from '@/lib/constants/docs'

interface DocsButtonProps {
  /** Left out: the front page of Socket's documentation */
  href?: string
  abbrev?: boolean
  className?: string
}

export const DocsButton = ({ href, abbrev = true, className }: DocsButtonProps) => {
  return (
    <Button
      asChild
      type="default"
      className={className}
      icon={<BookOpen />}
      onClick={(e) => e.stopPropagation()}
    >
      <a target="_blank" rel="noopener noreferrer" href={href || getDocsLandingUrl()}>
        {abbrev ? 'Docs' : 'Documentation'}
      </a>
    </Button>
  )
}

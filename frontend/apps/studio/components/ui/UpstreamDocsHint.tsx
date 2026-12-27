import { useEffect } from 'react'

import { isUpstreamDocsUrl, UPSTREAM_DOCS_HINT } from '@/lib/constants/docs'

/**
 * Says on every link to Supabase's documentation that this is where it leads.
 *
 * Several hundred guide links are written inline across the dashboard. Rather than touch
 * each one, this watches the pointer and keyboard focus and gives such a link its tooltip
 * the moment someone reaches it. A link that already has a title keeps it.
 */
export function UpstreamDocsHint() {
  useEffect(() => {
    const mark = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const link = target.closest('a[href]')
      if (!link || link.hasAttribute('title')) return
      if (isUpstreamDocsUrl(link.getAttribute('href'))) link.setAttribute('title', UPSTREAM_DOCS_HINT)
    }

    document.addEventListener('pointerover', mark)
    document.addEventListener('focusin', mark)
    return () => {
      document.removeEventListener('pointerover', mark)
      document.removeEventListener('focusin', mark)
    }
  }, [])

  return null
}

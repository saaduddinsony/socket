import { X } from 'lucide-react'
import Link from 'next/link'
import { useEffect } from 'react'
import { Button } from 'ui'

import { whatsNewFor } from './WhatsNew.utils'
import { useUpdateStatusQuery } from '@/data/updates/updates-query'
import { useLocalStorageQuery } from '@/hooks/misc/useLocalStorage'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'

const SEEN_KEY = 'socket-version-seen'
const linkClass =
  'mt-3 inline-block text-sm text-foreground underline decoration-foreground-muted/50 underline-offset-4 hover:decoration-foreground'

/**
 * After an update, says once what changed, from the release's own notes.
 * Closing it, or opening the full notes, records the running version.
 */
export const WhatsNew = () => {
  const { data: status } = useUpdateStatusQuery()
  const { data: organization } = useSelectedOrganizationQuery()
  const [seen, setSeen, { isSuccess: seenLoaded }] = useLocalStorageQuery<string | null>(
    SEEN_KEY,
    null
  )

  const current = status?.currentVersion

  // A first visit has nothing to compare with: remember the version quietly.
  useEffect(() => {
    if (seenLoaded && current && !seen) setSeen(current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seenLoaded, current, seen])

  if (!seenLoaded) return null
  const note = whatsNewFor({ current, latest: status?.latest, seen })
  if (!note) return null

  const markSeen = () => setSeen(note.version)

  return (
    <section
      aria-labelledby="whats-new-title"
      data-testid="whats-new"
      className="rounded-3xl border border-default bg-surface-100 p-5 md:p-6"
    >
      <div className="flex items-start justify-between gap-4">
        <h2 id="whats-new-title" className="text-base font-medium text-foreground">
          Socket was updated to {note.version}
        </h2>
        <Button
          type="text"
          className="rounded-full shrink-0"
          icon={<X size={14} />}
          onClick={markSeen}
          aria-label="Close this note"
        >
          Close
        </Button>
      </div>
      <ul className="mt-3 flex list-disc flex-col gap-1.5 pl-5 text-sm text-foreground-light">
        {note.highlights.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {status?.latest?.url ? (
        <a
          href={status.latest.url}
          target="_blank"
          rel="noreferrer"
          onClick={markSeen}
          className={linkClass}
        >
          Read the full release notes
        </a>
      ) : organization?.slug ? (
        <Link href={`/org/${organization.slug}/updates`} onClick={markSeen} className={linkClass}>
          Open Updates
        </Link>
      ) : null}
    </section>
  )
}

import Link from 'next/link'
import type { ReactNode } from 'react'
import {
  cn,
  HoverCard_Shadcn_ as HoverCard,
  HoverCardContent_Shadcn_ as HoverCardContent,
  HoverCardTrigger_Shadcn_ as HoverCardTrigger,
} from 'ui'

export interface EntityPreviewRow {
  label: string
  value: ReactNode
}

interface EntityLinkProps {
  href: string
  children: ReactNode
  /** What kind of thing this is, shown above the name in the preview. */
  kind?: string
  /** The few facts worth knowing from where the link stands. No rows, no preview. */
  preview?: EntityPreviewRow[]
  description?: string | null
  className?: string
}

/**
 * A named thing (agent, knowledge base, source) as a link to its own page.
 * With `preview`, hovering or focusing it answers the quick question in place.
 */
export function EntityLink({
  href,
  children,
  kind,
  preview,
  description,
  className,
}: EntityLinkProps) {
  const link = (
    <Link
      href={href}
      className={cn(
        'text-foreground underline decoration-foreground-muted/50 underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:decoration-foreground',
        className
      )}
    >
      {children}
    </Link>
  )

  if (!preview || preview.length === 0) return link

  return (
    <HoverCard openDelay={250} closeDelay={100}>
      <HoverCardTrigger asChild>{link}</HoverCardTrigger>
      <HoverCardContent side="top" align="start" className="w-64 rounded-xl p-4">
        {kind && <p className="text-xs text-foreground-lighter">{kind}</p>}
        <p className="text-sm font-medium text-foreground truncate">{children}</p>
        {description && (
          <p className="mt-1 text-xs text-foreground-light line-clamp-2">{description}</p>
        )}
        <dl className="mt-3 space-y-1.5">
          {preview.map((row) => (
            <div key={row.label} className="flex items-baseline justify-between gap-3 text-xs">
              <dt className="text-foreground-lighter">{row.label}</dt>
              <dd className="text-foreground text-right tabular-nums">{row.value}</dd>
            </div>
          ))}
        </dl>
      </HoverCardContent>
    </HoverCard>
  )
}

/** Preview rows for a knowledge base, from the fields its list endpoint returns. */
export function knowledgeBasePreview(kb: {
  source_counts?: { indexed: number; indexing: number; failed: number; total: number }
  chunk_count?: number
}): EntityPreviewRow[] {
  const counts = kb.source_counts
  if (!counts) return []
  const rows: EntityPreviewRow[] = [
    { label: 'Sources indexed', value: `${counts.indexed} of ${counts.total}` },
  ]
  if (counts.indexing > 0) rows.push({ label: 'Indexing now', value: counts.indexing })
  if (counts.failed > 0) rows.push({ label: 'Failed', value: counts.failed })
  if (typeof kb.chunk_count === 'number') {
    rows.push({ label: 'Chunks', value: kb.chunk_count.toLocaleString() })
  }
  return rows
}

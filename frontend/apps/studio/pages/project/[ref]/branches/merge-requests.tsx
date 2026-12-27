import { useParams } from 'common'
import { GitMerge } from 'lucide-react'
import Link from 'next/link'
import { Badge, Button, Card, CardContent } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import BranchLayout from '@/components/layouts/BranchLayout/BranchLayout'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import { useMergesQuery, type MergeRecord } from '@/data/branches/socket-branching'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const formatDate = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''

function MergeRow({ merge }: { merge: MergeRecord }) {
  const steps = merge.steps ?? []
  const lost = steps.filter((step) => step.destructive).length
  return (
    <li className="flex flex-col gap-2 px-6 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-foreground">
          {merge.direction === 'update'
            ? `Production into "${merge.branch_name}"`
            : `"${merge.branch_name}" into production`}
        </span>
        {merge.status === 'done' && <Badge variant="success">Done</Badge>}
        {merge.status === 'failed' && <Badge variant="destructive">Stopped, nothing changed</Badge>}
        {merge.status === 'running' && <Badge variant="default">Running</Badge>}
      </div>
      <p className="text-xs text-foreground-lighter">
        {formatDate(merge.started_at)}. {steps.length} {steps.length === 1 ? 'change' : 'changes'}
        {lost > 0 ? `, ${lost} of them deleting or converting data` : ''}.
        {merge.backup_name ? ` Backup taken before: ${merge.backup_name}.` : ''}
      </p>
      {merge.error && <p className="break-words text-sm text-foreground-light">{merge.error}</p>}
      {steps.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-foreground-lighter">
            Show the changes
          </summary>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-5 text-sm text-foreground-light">
            {steps.map((step) => (
              <li key={step.id} className="break-words">
                {step.title}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  )
}

const MergeHistoryPage: NextPageWithLayout = () => {
  const { ref = 'default' } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const projectRef = project?.parent_project_ref || ref
  const { data: merges, isPending, error } = useMergesQuery(projectRef)

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="heading-title">Merges</h1>
        <p className="max-w-2xl text-sm text-foreground-light">
          Every merge between a branch and production: what it changed, and the backup that was
          taken just before.
        </p>
      </div>

      {error && (
        <Admonition type="warning" title="The merges could not be read" description={error.message} />
      )}

      <Card>
        <CardContent className="p-0">
          {isPending && (
            <div className="px-6 py-4">
              <GenericSkeletonLoader />
            </div>
          )}
          {!isPending && !error && (merges ?? []).length === 0 && (
            <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
              <GitMerge size={24} strokeWidth={1.5} className="text-foreground-lighter" />
              <p className="text-sm text-foreground">Nothing has been merged yet</p>
              <p className="max-w-sm text-sm text-foreground-light">
                Open a branch and choose Review and merge to see what it would change.
              </p>
              <Button asChild size="tiny" type="default">
                <Link href={`/project/${projectRef}/branches`}>Go to branches</Link>
              </Button>
            </div>
          )}
          {(merges ?? []).length > 0 && (
            <ul className="flex flex-col divide-y divide-border">
              {merges!.map((merge) => (
                <MergeRow key={merge.id} merge={merge} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

MergeHistoryPage.getLayout = (page) => (
  <DefaultLayout>
    <BranchLayout>{page}</BranchLayout>
  </DefaultLayout>
)

export default MergeHistoryPage

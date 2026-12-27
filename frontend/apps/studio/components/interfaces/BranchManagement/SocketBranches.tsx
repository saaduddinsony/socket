import { useParams } from 'common'
import { GitBranch, GitMerge, Loader2, RefreshCw, Shield, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { TextConfirmModal } from '@/components/ui/TextConfirmModalWrapper'
import { useBranchDeleteMutation } from '@/data/branches/branch-delete-mutation'
import { useBranchesQuery } from '@/data/branches/branches-query'
import { isBranchBeingMade, type SocketBranch } from '@/data/branches/socket-branching'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { IS_PHP_EDITION } from '@/lib/edition'
import { useAppStateSnapshot } from '@/state/app-state'

const formatDate = (value: string | null | undefined) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : ''

function BranchState({ branch }: { branch: SocketBranch }) {
  if (isBranchBeingMade(branch)) {
    return (
      <span className="flex items-center gap-2 text-sm text-foreground-light" aria-live="polite">
        <Loader2 size={14} className="animate-spin shrink-0" />
        {branch.status_detail || 'Being made'}
      </span>
    )
  }
  if (branch.status === 'MIGRATIONS_FAILED') {
    return <Badge variant="destructive">Could not be made</Badge>
  }
  return <Badge variant="success">Ready</Badge>
}

function BranchRow({ branch, onDelete }: { branch: SocketBranch; onDelete: () => void }) {
  const ownStack = branch.kind === 'stack'
  const ready = branch.status === 'MIGRATIONS_PASSED'
  const failed = branch.status === 'MIGRATIONS_FAILED'

  return (
    <div className="flex flex-col gap-3 px-6 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <GitBranch size={14} strokeWidth={1.5} className="shrink-0 text-foreground-light" />
            <span className="truncate text-sm text-foreground" title={branch.name}>
              {branch.name}
            </span>
            {branch.pr_number ? <Badge variant="default">Pull request #{branch.pr_number}</Badge> : null}
            {ownStack ? (
              <BranchState branch={branch} />
            ) : (
              <Badge variant="default">Older kind</Badge>
            )}
          </div>
          <p className="text-xs text-foreground-lighter">
            {ownStack
              ? `Own database, sign-ins and files. Made ${formatDate(branch.created_at)}${branch.with_data ? ', with a copy of production\u2019s data' : ', without production\u2019s data'}.`
              : 'A copy of the tables in a schema of the same database. It keeps working and keeps its data, but it cannot be merged.'}
            {branch.merged_at ? ` Last merged ${formatDate(branch.merged_at)}.` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {ownStack && ready && (
            <>
              <Button asChild type="default" size="tiny">
                <Link href={`/project/${branch.project_ref}`}>Open</Link>
              </Button>
              <Button asChild type="default" size="tiny" icon={<RefreshCw size={12} />}>
                <Link href={`/project/${branch.project_ref}/merge?direction=update`}>
                  Update from production
                </Link>
              </Button>
              <Button asChild type="primary" size="tiny" icon={<GitMerge size={12} />}>
                <Link href={`/project/${branch.project_ref}/merge`}>Review and merge</Link>
              </Button>
            </>
          )}
          {!ownStack && (
            <Button asChild type="default" size="tiny">
              <Link href={`/project/${branch.project_ref}/merge`}>Compare tables</Link>
            </Button>
          )}
          <Button
            type="text"
            size="tiny"
            className="px-1"
            icon={<Trash2 size={14} />}
            aria-label={`Delete branch ${branch.name}`}
            disabled={ownStack && isBranchBeingMade(branch)}
            onClick={onDelete}
          />
        </div>
      </div>

      {failed && (
        <Admonition
          type="destructive"
          title="This branch could not be made"
          description={
            <>
              {branch.status_detail || 'No reason was recorded.'} Production was not changed. Delete
              the branch and make it again.
            </>
          }
        />
      )}
    </div>
  )
}

/** The branches of a project on a self-hosted server. */
export const SocketBranches = () => {
  const { ref = 'default' } = useParams()
  const snap = useAppStateSnapshot()
  const { data: project } = useSelectedProjectQuery()
  const projectRef = project?.parent_project_ref || ref
  const [toDelete, setToDelete] = useState<SocketBranch | null>(null)

  const {
    data: branches,
    isPending,
    error,
  } = useBranchesQuery(
    { projectRef },
    {
      // A branch takes about a minute to make; show its steps as they happen
      refetchInterval: (query) =>
        ((query.state.data as SocketBranch[] | undefined) ?? []).some(isBranchBeingMade)
          ? 3000
          : false,
    }
  )

  const { mutate: deleteBranch, isPending: isDeleting } = useBranchDeleteMutation({
    onSuccess: () => {
      toast.success('The branch was deleted')
      setToDelete(null)
    },
    onError: (deleteError) => toast.error(deleteError.message),
  })

  const others = ((branches ?? []) as SocketBranch[]).filter((branch) => !branch.is_default)

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="heading-title">Branches</h1>
          <p className="max-w-2xl text-sm text-foreground-light">
            A branch is a separate copy of this project&apos;s setup, with its own database,
            sign-ins and files. Try a change there, look at exactly what it would do to production,
            then merge it.
          </p>
        </div>
        <Button type="primary" onClick={() => snap.setShowCreateBranchModal(true)}>
          New branch
        </Button>
      </div>

      {error && (
        <Admonition
          type="warning"
          title="The branches could not be read"
          description={error.message}
        />
      )}

      <Card>
        <CardContent className="flex flex-col divide-y divide-border p-0">
          <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Shield size={14} strokeWidth={1.5} className="shrink-0 text-warning" />
                <span className="text-sm text-foreground">main</span>
                <Badge variant="default">Production</Badge>
              </div>
              <p className="text-xs text-foreground-lighter">
                What your app uses. Only a merge you confirm changes it.
              </p>
            </div>
            <Button asChild type="default" size="tiny">
              <Link href={`/project/${projectRef}`}>Open</Link>
            </Button>
          </div>

          {isPending && (
            <div className="px-6 py-4">
              <GenericSkeletonLoader />
            </div>
          )}

          {!isPending && others.length === 0 && !error && (
            <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
              <GitBranch size={24} strokeWidth={1.5} className="text-foreground-lighter" />
              <p className="text-sm text-foreground">No branches yet</p>
              <p className="max-w-sm text-sm text-foreground-light">
                Make one to try a change to your tables, policies or sign-in settings without
                touching production.
              </p>
            </div>
          )}

          {others.map((branch) => (
            <BranchRow key={branch.id} branch={branch} onDelete={() => setToDelete(branch)} />
          ))}
        </CardContent>
      </Card>

      <TextConfirmModal
        visible={toDelete !== null}
        onCancel={() => setToDelete(null)}
        onConfirm={() => {
          if (toDelete) deleteBranch({ branchRef: toDelete.id, projectRef })
        }}
        title="Delete branch"
        confirmString={toDelete?.name ?? ''}
        confirmLabel="Delete branch"
        confirmPlaceholder="Type the branch name"
        loading={isDeleting}
        alert={{
          title: `Delete the branch "${toDelete?.name}"`,
          description:
            toDelete?.kind === 'stack'
              ? IS_PHP_EDITION
                ? 'Its tables and every row in them are removed now. This cannot be undone. Production is not touched.'
                : 'Its services stop now. Its database and files are kept on the server for 7 days and then removed. Production is not touched.'
              : 'Its schema and every row in it are removed now. This cannot be undone. Production is not touched.',
        }}
      />
    </div>
  )
}

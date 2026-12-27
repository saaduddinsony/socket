import { useParams } from 'common'
import { ArrowLeft, GitMerge } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect } from 'react'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { DatabaseDiffPanel } from '@/components/interfaces/BranchManagement/DatabaseDiffPanel'
import { SocketMerge } from '@/components/interfaces/BranchManagement/SocketMerge'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import { ProjectLayout } from '@/components/layouts/ProjectLayout'
import { useBranchDiffQuery } from '@/data/branches/branch-diff-query'
import { useBranchesQuery } from '@/data/branches/branches-query'
import type { SocketBranch } from '@/data/branches/socket-branching'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const MergeBranchPage: NextPageWithLayout = () => {
  const router = useRouter()
  const { ref: branchRef = '' } = useParams()
  const { data: project, isSuccess: isProjectLoaded } = useSelectedProjectQuery()

  const parentProjectRef = project?.parent_project_ref || 'default'

  // The branch is looked up in the list, which the page header loads anyway, so that an
  // address that is not a branch is noticed without a failing request.
  const { data: branches, isSuccess: isBranchesLoaded } = useBranchesQuery(
    { projectRef: parentProjectRef },
    { enabled: isProjectLoaded }
  )
  const branch = (branches as SocketBranch[] | undefined)?.find(
    (b) => b.project_ref === branchRef && !b.is_default
  )
  const isLoadingBranch = !isBranchesLoaded
  const isBranchMissing = isBranchesLoaded && !branch
  const isOlderKind = !!branch && branch.kind !== 'stack'

  const { data: diffContent, isPending: isLoadingDiff } = useBranchDiffQuery(
    { projectRef: parentProjectRef, branchRef },
    { enabled: isOlderKind }
  )

  // Opened for a project that is not a branch (for example the main one), there is
  // nothing to compare. Go to the list of branches.
  useEffect(() => {
    if (isBranchMissing) router.replace(`/project/${parentProjectRef}/branches`)
  }, [isBranchMissing, parentProjectRef, router])

  if (!branch) {
    return (
      <div className="mx-auto w-full max-w-5xl p-6">
        <GenericSkeletonLoader />
      </div>
    )
  }

  if (!isOlderKind) {
    return (
      <SocketMerge
        // Each direction starts with its own choices and confirmations
        key={`${branch.id}-${router.query.direction === 'update' ? 'update' : 'merge'}`}
        branch={branch}
        projectRef={parentProjectRef}
        direction={router.query.direction === 'update' ? 'update' : 'merge'}
      />
    )
  }

  return (
    <div className="flex flex-col h-full p-6 gap-y-4 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-start gap-3">
        <Button asChild type="default" size="tiny" icon={<ArrowLeft size={14} />}>
          <Link href={`/project/${parentProjectRef}/branches`}>Back to branches</Link>
        </Button>
        <div className="min-w-0">
          <h1 className="heading-title flex items-center gap-2">
            <GitMerge size={20} className="text-brand shrink-0" />
            Compare &quot;{branch.name}&quot; with production
          </h1>
          <p className="text-sm text-foreground-lighter">
            See which tables this branch adds or removes compared with production
          </p>
        </div>
      </div>

      <Admonition
        type="default"
        title="This branch is of the older kind and cannot be merged"
        description={
          <>
            It is a copy of your tables in a schema of its own, in the same database as
            production. It keeps working and keeps its data. Nothing on this page changes
            production: to bring a change over, run its SQL on main yourself, or make a new
            branch, which gets its own database and a real merge. The comparison below lists
            added and removed tables only.
          </>
        }
        actions={
          <Button asChild type="default">
            <Link href={`/project/${parentProjectRef}/sql/new`}>Open the SQL editor on main</Link>
          </Button>
        }
      />

      <div className="flex-1 min-h-[500px]">
        <DatabaseDiffPanel
          diffContent={diffContent}
          isLoading={isLoadingDiff || isLoadingBranch}
          currentBranchRef={branchRef}
        />
      </div>
    </div>
  )
}

MergeBranchPage.getLayout = (page) => (
  <DefaultLayout>
    <ProjectLayout product="Branching" isBlocking={false}>
      {page}
    </ProjectLayout>
  </DefaultLayout>
)

export default MergeBranchPage

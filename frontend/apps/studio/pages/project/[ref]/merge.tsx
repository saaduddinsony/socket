import { useParams } from 'common'
import { ArrowLeft, GitMerge } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect } from 'react'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns'

import { DatabaseDiffPanel } from '@/components/interfaces/BranchManagement/DatabaseDiffPanel'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import { ProjectLayout } from '@/components/layouts/ProjectLayout'
import { useBranchDiffQuery } from '@/data/branches/branch-diff-query'
import { useBranchesQuery } from '@/data/branches/branches-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const MergeBranchPage: NextPageWithLayout = () => {
  const router = useRouter()
  const { ref: branchRef = '' } = useParams()
  const { data: project } = useSelectedProjectQuery()

  const parentProjectRef = project?.parent_project_ref || 'default'

  // The branch is looked up in the list, which the page header loads anyway, so that an
  // address that is not a branch is noticed without a failing request.
  const { data: branches, isSuccess: isBranchesLoaded } = useBranchesQuery({
    projectRef: parentProjectRef,
  })
  const branch = branches?.find((b) => b.project_ref === branchRef && !b.is_default)
  const isLoadingBranch = !isBranchesLoaded
  const isBranchMissing = isBranchesLoaded && !branch

  const { data: diffContent, isPending: isLoadingDiff } = useBranchDiffQuery(
    { projectRef: parentProjectRef, branchRef },
    { enabled: Boolean(branch) }
  )

  // Opened for a project that is not a branch (for example the main one), there is
  // nothing to compare, and the page used to wait forever. Go to the list of branches.
  useEffect(() => {
    if (isBranchMissing) router.replace(`/project/${parentProjectRef}/branches`)
  }, [isBranchMissing, parentProjectRef, router])

  return (
    <div className="flex flex-col h-full p-6 gap-y-4 max-w-6xl mx-auto">
      <div className="flex flex-wrap items-start gap-3">
        <Button asChild type="default" size="tiny" icon={<ArrowLeft size={14} />}>
          <Link href={`/project/${parentProjectRef}/branches`}>Back to branches</Link>
        </Button>
        <div className="min-w-0">
          <h1 className="heading-title flex items-center gap-2">
            <GitMerge size={20} className="text-brand shrink-0" />
            Compare &quot;{branch?.name || branchRef}&quot; with production
          </h1>
          <p className="text-sm text-foreground-lighter">
            See which tables this branch adds or removes compared with production
          </p>
        </div>
      </div>

      <Admonition
        type="default"
        title="Merging from the dashboard is not available yet"
        description={
          <>
            Nothing on this page changes production. A branch is a copy of your tables in a
            schema of its own, in the same database. To bring a change to production, run its
            SQL on the main branch yourself. The comparison below lists added and removed
            tables only: changes to columns, rows, functions and policies are not shown.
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
          isLoading={!isBranchMissing && (isLoadingDiff || isLoadingBranch)}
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

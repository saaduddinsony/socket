import { useParams } from 'common'
import Link from 'next/link'
import { Button } from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'

import { CronjobsTab } from '@/components/interfaces/Integrations/CronJobs/CronJobsTab'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { useDatabaseExtensionsQuery } from '@/data/database-extensions/database-extensions-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const DatabaseCronPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { data: extensions, isPending } = useDatabaseExtensionsQuery({
    projectRef: project?.ref,
    connectionString: project?.connectionString,
  })

  // The jobs list reads pg_cron's own tables, which exist only once pg_cron is on.
  const isCronInstalled = !!extensions?.find((ext) => ext.name === 'pg_cron')?.installed_version

  if (isPending) {
    return (
      <div className="p-6">
        <GenericSkeletonLoader />
      </div>
    )
  }

  if (!isCronInstalled) {
    return (
      <div className="p-6 max-w-3xl">
        <Admonition
          type="default"
          title="Cron Jobs are not turned on yet"
          description="Cron Jobs run SQL on a schedule with the pg_cron extension. Turn the extension on to create your first job."
          actions={
            <Button asChild type="default">
              <Link href={`/project/${ref}/integrations/cron`}>Turn on pg_cron</Link>
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full w-full">
      <CronjobsTab />
    </div>
  )
}

DatabaseCronPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Cron Jobs">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default DatabaseCronPage

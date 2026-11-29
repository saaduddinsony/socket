import { useParams } from 'common'
import Link from 'next/link'
import { Button } from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'

import Migrations from '@/components/interfaces/Database/Migrations/Migrations'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import type { NextPageWithLayout } from '@/types'

const MigrationsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const projectRef = typeof ref === 'string' ? ref : ref?.[0] || 'default'

  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Database Migrations</PageHeaderTitle>
            <PageHeaderDescription>
              History of schema migrations applied to your Postgres database
            </PageHeaderDescription>
          </PageHeaderSummary>
          <div className="flex items-center gap-2">
            <Button asChild type="default" size="tiny">
              <Link href={`/project/${projectRef}/database/import-export`}>
                Import & Export / Migrations
              </Link>
            </Button>
          </div>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large">
        <PageSection>
          <PageSectionContent>
            <Migrations />
          </PageSectionContent>
        </PageSection>
      </PageContainer>
    </>
  )
}

MigrationsPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Migrations">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default MigrationsPage

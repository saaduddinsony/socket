import { useParams } from 'common'
import Link from 'next/link'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { AuditLogs } from '@/components/interfaces/Organization/AuditLogs/AuditLogs'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import OrganizationLayout from '@/components/layouts/OrganizationLayout'
import OrganizationSettingsLayout from '@/components/layouts/ProjectLayout/OrganizationSettingsLayout'
import { useRoleIn, useSignedInPerson } from '@/data/self-hosted-team/team'
import { ROLE } from '@/lib/api/self-hosted/team/roles'
import type { NextPageWithLayout } from '@/types'

const OrgAuditLogsPage: NextPageWithLayout = () => {
  const { slug } = useParams()
  const { isSuccess } = useSignedInPerson()
  const role = useRoleIn(slug)
  // The server refuses the log to anyone else, so say that instead of showing its refusal
  const mayRead = !isSuccess || (role !== undefined && role <= ROLE.ADMINISTRATOR)

  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Audit Logs</PageHeaderTitle>
            <PageHeaderDescription>
              Who signed in and what was changed in this organization, kept for a year
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        {mayRead ? (
          <AuditLogs />
        ) : (
          <div className="rounded-[24px] border border-default bg-surface-100 px-6 py-5">
            <p className="text-sm text-foreground">
              Owners and administrators can read this organization's audit log.
            </p>
            <p className="mt-1 text-sm text-foreground-light">
              What you did yourself is under{' '}
              <Link href="/account/audit" className="text-foreground underline">
                Account &gt; Audit Logs
              </Link>
              .
            </p>
          </div>
        )}
      </PageContainer>
    </>
  )
}

OrgAuditLogsPage.getLayout = (page) => (
  <DefaultLayout>
    <OrganizationLayout title="Audit Logs">
      <OrganizationSettingsLayout>{page}</OrganizationSettingsLayout>
    </OrganizationLayout>
  </DefaultLayout>
)

export default OrgAuditLogsPage

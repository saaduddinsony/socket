import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { SelfHostedCompanySignIn } from '@/components/interfaces/Organization/CompanySignIn/SelfHostedCompanySignIn'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import OrganizationLayout from '@/components/layouts/OrganizationLayout'
import OrganizationSettingsLayout from '@/components/layouts/ProjectLayout/OrganizationSettingsLayout'
import type { NextPageWithLayout } from '@/types'

const OrgCompanySignInPage: NextPageWithLayout = () => {
  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Company sign-in</PageHeaderTitle>
            <PageHeaderDescription>
              Let people sign in to this organization through your company&apos;s OpenID provider
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        <SelfHostedCompanySignIn />
      </PageContainer>
    </>
  )
}

OrgCompanySignInPage.getLayout = (page) => (
  <DefaultLayout>
    <OrganizationLayout title="Company sign-in">
      <OrganizationSettingsLayout>{page}</OrganizationSettingsLayout>
    </OrganizationLayout>
  </DefaultLayout>
)

export default OrgCompanySignInPage

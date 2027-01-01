import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { CustomDomainsSettings } from '@/components/interfaces/Settings/CustomDomains/CustomDomainsSettings'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import SettingsLayout from '@/components/layouts/ProjectSettingsLayout/SettingsLayout'
import { IS_PLATFORM } from '@/lib/constants'
import type { NextPageWithLayout } from '@/types'

const CustomDomainsPage: NextPageWithLayout = () => {
  return (
    <>
      <PageHeader size="small">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Custom Domains</PageHeaderTitle>
            <PageHeaderDescription>
              Your own domain for this project, with the DNS record to add and its certificate
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="small">{!IS_PLATFORM && <CustomDomainsSettings />}</PageContainer>
    </>
  )
}

CustomDomainsPage.getLayout = (page) => (
  <DefaultLayout>
    <SettingsLayout title="Custom Domains">{page}</SettingsLayout>
  </DefaultLayout>
)
export default CustomDomainsPage

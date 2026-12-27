import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'

import { RealtimeSettings } from '@/components/interfaces/Realtime/RealtimeSettings'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import RealtimeLayout from '@/components/layouts/RealtimeLayout/RealtimeLayout'
import type { NextPageWithLayout } from '@/types'

const RealtimeSettingsPage: NextPageWithLayout = () => {
  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Realtime Settings</PageHeaderTitle>
            <PageHeaderDescription>
              Connection limits and access for your realtime channels
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        <PageSection>
          <PageSectionContent>
            <RealtimeSettings />
          </PageSectionContent>
        </PageSection>
      </PageContainer>
    </>
  )
}

RealtimeSettingsPage.getLayout = (page) => (
  <DefaultLayout>
    <RealtimeLayout title="Realtime Settings">{page}</RealtimeLayout>
  </DefaultLayout>
)

export default RealtimeSettingsPage

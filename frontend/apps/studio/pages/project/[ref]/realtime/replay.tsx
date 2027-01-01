import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'

import { Replay } from '@/components/interfaces/Realtime/Replay'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import RealtimeLayout from '@/components/layouts/RealtimeLayout/RealtimeLayout'
import type { NextPageWithLayout } from '@/types'

const RealtimeReplayPage: NextPageWithLayout = () => {
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Replay</PageHeaderTitle>
            <PageHeaderDescription>
              Clients that join late or reconnect get the messages they missed
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large">
        <PageSection>
          <PageSectionContent>
            <Replay />
          </PageSectionContent>
        </PageSection>
      </PageContainer>
    </>
  )
}

RealtimeReplayPage.getLayout = (page) => (
  <DefaultLayout>
    <RealtimeLayout title="Replay">{page}</RealtimeLayout>
  </DefaultLayout>
)

export default RealtimeReplayPage

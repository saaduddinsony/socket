import { RealtimeSettings } from '@/components/interfaces/Realtime/RealtimeSettings'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import RealtimeLayout from '@/components/layouts/RealtimeLayout/RealtimeLayout'
import type { NextPageWithLayout } from '@/types'

const RealtimeSettingsPage: NextPageWithLayout = () => {
  return <RealtimeSettings />
}

RealtimeSettingsPage.getLayout = (page) => (
  <DefaultLayout>
    <RealtimeLayout title="Realtime Settings">{page}</RealtimeLayout>
  </DefaultLayout>
)

export default RealtimeSettingsPage

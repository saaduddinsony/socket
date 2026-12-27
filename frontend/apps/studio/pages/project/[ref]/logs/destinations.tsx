import { LogDestinations } from '@/components/interfaces/Logs/LogDestinations'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const LogDestinationsPage: NextPageWithLayout = () => <LogDestinations />

LogDestinationsPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Send logs to other tools">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default LogDestinationsPage

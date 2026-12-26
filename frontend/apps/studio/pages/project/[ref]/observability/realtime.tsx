import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import { ServiceCharts } from '@/components/interfaces/Observability/ServerMetrics/ServiceCharts'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const RealtimeObservabilityPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="Realtime"
    description="Requests to /realtime/v1. A WebSocket connection is counted when it closes."
  >
    {({ metrics }) => <ServiceCharts metrics={metrics} services={['realtime']} />}
  </ServerMetricsPage>
)

RealtimeObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Realtime">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default RealtimeObservabilityPage

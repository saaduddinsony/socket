import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import { ServiceCharts } from '@/components/interfaces/Observability/ServerMetrics/ServiceCharts'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const PostgrestObservabilityPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="Data API"
    description="Requests to /rest/v1, counted by the API gateway"
  >
    {({ metrics }) => <ServiceCharts metrics={metrics} services={['rest']} />}
  </ServerMetricsPage>
)

PostgrestObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Data API">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default PostgrestObservabilityPage

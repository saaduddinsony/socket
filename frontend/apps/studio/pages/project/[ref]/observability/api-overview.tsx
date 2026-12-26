import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import { ServiceCharts } from '@/components/interfaces/Observability/ServerMetrics/ServiceCharts'
import { ServiceTable } from '@/components/interfaces/Observability/ServerMetrics/ServiceTable'
import { API_SERVICES } from '@/lib/api/self-hosted/metrics.types'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const ApiOverviewPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="API Gateway"
    description="Every request to your APIs. Requests from Studio itself are not included."
  >
    {({ metrics }) => (
      <>
        <ServiceCharts metrics={metrics} services={API_SERVICES} />
        <ServiceTable metrics={metrics} />
      </>
    )}
  </ServerMetricsPage>
)

ApiOverviewPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="API Gateway">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default ApiOverviewPage

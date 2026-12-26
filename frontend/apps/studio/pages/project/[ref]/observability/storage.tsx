import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import { ServiceCharts } from '@/components/interfaces/Observability/ServerMetrics/ServiceCharts'
import { StorageUsage } from '@/components/interfaces/Observability/ServerMetrics/StorageUsage'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const StorageObservabilityPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="Storage"
    description="What is stored now, and requests to /storage/v1 counted by the API gateway"
  >
    {({ metrics }) => (
      <>
        <ServiceCharts metrics={metrics} services={['storage']} />
        <StorageUsage />
      </>
    )}
  </ServerMetricsPage>
)

StorageObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Storage">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default StorageObservabilityPage

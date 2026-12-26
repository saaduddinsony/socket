import { DatabaseCharts } from '@/components/interfaces/Observability/ServerMetrics/DatabaseCharts'
import { DatabaseSize } from '@/components/interfaces/Observability/ServerMetrics/DatabaseSize'
import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const DatabaseObservabilityPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="Database"
    description="The database, and the server that it shares with the rest of Socket"
  >
    {({ metrics }) => (
      <>
        <DatabaseCharts metrics={metrics} />
        <DatabaseSize />
      </>
    )}
  </ServerMetricsPage>
)

DatabaseObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Database">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default DatabaseObservabilityPage

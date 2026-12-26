import { AuthActivity } from '@/components/interfaces/Observability/ServerMetrics/AuthActivity'
import { ServerMetricsPage } from '@/components/interfaces/Observability/ServerMetrics/ServerMetricsPage'
import { ServiceCharts } from '@/components/interfaces/Observability/ServerMetrics/ServiceCharts'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const AuthObservabilityPage: NextPageWithLayout = () => (
  <ServerMetricsPage
    title="Auth"
    description="What users did, and requests to /auth/v1 counted by the API gateway"
  >
    {({ metrics, range }) => (
      <>
        <AuthActivity range={range} />
        <ServiceCharts metrics={metrics} services={['auth']} />
      </>
    )}
  </ServerMetricsPage>
)

AuthObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Auth">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default AuthObservabilityPage

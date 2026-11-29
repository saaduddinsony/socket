import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import Reports from '@/components/interfaces/Reports/Reports'
import type { NextPageWithLayout } from '@/types'

const CustomReportPage: NextPageWithLayout = () => {
  return <Reports />
}

CustomReportPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Custom Report">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default CustomReportPage

import { LogsExplorer } from '@/components/interfaces/Logs/LogsExplorer'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const LogsPage: NextPageWithLayout = () => <LogsExplorer />

LogsPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Logs">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default LogsPage

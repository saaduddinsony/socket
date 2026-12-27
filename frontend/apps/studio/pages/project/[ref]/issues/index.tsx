import { IssuesList } from '@/components/interfaces/Issues/IssuesList'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

const IssuesPage: NextPageWithLayout = () => <IssuesList />

IssuesPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Issues">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default IssuesPage

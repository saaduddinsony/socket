import { useParams } from 'common'

import { AnalyticsBucketDetails } from '@/components/interfaces/Storage/AnalyticsBuckets/AnalyticsBucketDetails'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { PageLayout } from '@/components/layouts/PageLayout/PageLayout'
import StorageLayout from '@/components/layouts/StorageLayout/StorageLayout'
import type { NextPageWithLayout } from '@/types'

const AnalyticsBucketPage: NextPageWithLayout = () => {
  const { ref, bucketId } = useParams()

  return (
    <PageLayout
      title={bucketId}
      breadcrumbs={[
        { label: 'Analytics', href: `/project/${ref}/storage/analytics` },
        { label: 'Buckets', href: `/project/${ref}/storage/analytics` },
      ]}
    >
      <AnalyticsBucketDetails />
    </PageLayout>
  )
}

AnalyticsBucketPage.getLayout = (page) => (
  <DefaultLayout>
    <StorageLayout title="Buckets">{page}</StorageLayout>
  </DefaultLayout>
)

export default AnalyticsBucketPage

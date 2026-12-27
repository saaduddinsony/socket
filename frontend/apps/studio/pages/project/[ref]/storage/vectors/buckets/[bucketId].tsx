import { useParams } from 'common'

import { VectorBucketDetails } from '@/components/interfaces/Storage/VectorBuckets/VectorBucketDetails'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { PageLayout } from '@/components/layouts/PageLayout/PageLayout'
import StorageLayout from '@/components/layouts/StorageLayout/StorageLayout'
import type { NextPageWithLayout } from '@/types'

const VectorBucketPage: NextPageWithLayout = () => {
  const { ref, bucketId } = useParams()

  return (
    <PageLayout
      title={bucketId}
      breadcrumbs={[
        { label: 'Vectors', href: `/project/${ref}/storage/vectors` },
        { label: 'Buckets', href: `/project/${ref}/storage/vectors` },
      ]}
    >
      <VectorBucketDetails />
    </PageLayout>
  )
}

VectorBucketPage.getLayout = (page) => (
  <DefaultLayout>
    <StorageLayout title="Buckets">{page}</StorageLayout>
  </DefaultLayout>
)

export default VectorBucketPage

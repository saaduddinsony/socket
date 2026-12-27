import { useParams } from 'common'

import { PipelinesList } from '@/components/interfaces/Database/Pipelines/PipelinesList'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import type { NextPageWithLayout } from '@/types'

const DatabasePipelinesPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  return ref ? <PipelinesList key={ref} projectRef={ref} /> : null
}

DatabasePipelinesPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Pipelines">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default DatabasePipelinesPage

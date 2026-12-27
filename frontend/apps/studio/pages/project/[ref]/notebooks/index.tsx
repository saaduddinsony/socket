import { useParams } from 'common'

import { NotebooksList } from '@/components/interfaces/Notebooks/NotebooksList'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import NotebooksLayout from '@/components/layouts/NotebooksLayout/NotebooksLayout'
import type { NextPageWithLayout } from '@/types'

const NotebooksPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  return ref ? <NotebooksList projectRef={ref} /> : null
}

NotebooksPage.getLayout = (page) => (
  <DefaultLayout>
    <NotebooksLayout>{page}</NotebooksLayout>
  </DefaultLayout>
)

export default NotebooksPage

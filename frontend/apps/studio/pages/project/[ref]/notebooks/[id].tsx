import { useParams } from 'common'
import Link from 'next/link'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { PageContainer } from 'ui-patterns/PageContainer'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { NotebookEditor } from '@/components/interfaces/Notebooks/NotebookEditor'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import NotebooksLayout from '@/components/layouts/NotebooksLayout/NotebooksLayout'
import { useNotebookQuery } from '@/data/notebooks/notebooks-query'
import type { NextPageWithLayout } from '@/types'

const NotebookPage: NextPageWithLayout = () => {
  const { ref, id } = useParams()
  const { data: notebook, error, dataUpdatedAt } = useNotebookQuery(ref, id)

  if (ref && notebook) {
    // A copy opened again after a conflict starts a fresh editor
    return (
      <NotebookEditor
        key={`${notebook.id}-${dataUpdatedAt}`}
        projectRef={ref}
        notebook={notebook}
      />
    )
  }
  return (
    <PageContainer size="default" className="py-8">
      {error ? (
        <Admonition
          type="warning"
          title={error.code === 404 ? 'This notebook does not exist' : 'This notebook did not open'}
          description={
            error.code === 404 ? 'It was deleted, or it belongs to another project.' : error.message
          }
        >
          <Button asChild type="default" className="mt-3">
            <Link href={`/project/${ref}/notebooks`}>All notebooks</Link>
          </Button>
        </Admonition>
      ) : (
        <GenericSkeletonLoader />
      )}
    </PageContainer>
  )
}

NotebookPage.getLayout = (page) => (
  <DefaultLayout>
    <NotebooksLayout>{page}</NotebooksLayout>
  </DefaultLayout>
)

export default NotebookPage

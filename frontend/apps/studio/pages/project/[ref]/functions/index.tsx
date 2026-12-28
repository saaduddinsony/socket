import { useParams } from 'common'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { FunctionsList } from '@/components/interfaces/ServerFunctions/FunctionsList'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import FunctionsLayout from '@/components/layouts/FunctionsLayout/FunctionsLayout'
import { IS_PHP_EDITION } from '@/lib/edition'
import type { NextPageWithLayout } from '@/types'

const FunctionsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Functions</PageHeaderTitle>
            <PageHeaderDescription>
              Your own {IS_PHP_EDITION ? 'code' : 'TypeScript'}, run on this server behind the
              project’s API
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large">
        <FunctionsList projectRef={ref} />
      </PageContainer>
    </>
  )
}

FunctionsPage.getLayout = (page) => (
  <DefaultLayout>
    <FunctionsLayout title="Functions">{page}</FunctionsLayout>
  </DefaultLayout>
)

export default FunctionsPage

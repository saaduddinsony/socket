import { useParams } from 'common'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { SecretsManager } from '@/components/interfaces/ServerFunctions/SecretsManager'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import FunctionsLayout from '@/components/layouts/FunctionsLayout/FunctionsLayout'
import type { NextPageWithLayout } from '@/types'

const FunctionSecretsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  return (
    <>
      <PageHeader size="default">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Secrets</PageHeaderTitle>
            <PageHeaderDescription>
              Keys and passwords your functions need, kept out of their code
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="default">
        <SecretsManager projectRef={ref} />
      </PageContainer>
    </>
  )
}

FunctionSecretsPage.getLayout = (page) => (
  <DefaultLayout>
    <FunctionsLayout title="Secrets">{page}</FunctionsLayout>
  </DefaultLayout>
)

export default FunctionSecretsPage

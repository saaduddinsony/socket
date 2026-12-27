import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { SigningKeys } from '@/components/interfaces/SigningKeys/SigningKeys'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import SettingsLayout from '@/components/layouts/ProjectSettingsLayout/SettingsLayout'
import type { NextPageWithLayout } from '@/types'

const JwtKeysPage: NextPageWithLayout = () => (
  <>
    <PageHeader size="small">
      <PageHeaderMeta>
        <PageHeaderSummary>
          <PageHeaderTitle>JWT Keys</PageHeaderTitle>
          <PageHeaderDescription>
            The secret that signs the tokens of your users and the anon and service_role keys
          </PageHeaderDescription>
        </PageHeaderSummary>
      </PageHeaderMeta>
    </PageHeader>
    <SigningKeys />
  </>
)

JwtKeysPage.getLayout = (page) => (
  <DefaultLayout>
    <SettingsLayout title="JWT Keys">{page}</SettingsLayout>
  </DefaultLayout>
)

export default JwtKeysPage

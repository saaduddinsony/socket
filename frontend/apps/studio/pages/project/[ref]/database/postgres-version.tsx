import { useParams } from 'common'

import { PostgresVersion } from '@/components/interfaces/Database/PostgresVersion/PostgresVersion'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const PostgresVersionPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth>
        <PostgresVersion projectRef={ref} projectName={project?.name ?? ''} />
      </ScaffoldSection>
    </ScaffoldContainer>
  )
}

PostgresVersionPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Postgres version">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default PostgresVersionPage

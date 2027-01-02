import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import { CloudflareCachePanel } from '@/components/interfaces/Settings/General/CloudflareCache/CloudflareCachePanel'
import { CopyProjectPanel } from '@/components/interfaces/Settings/General/CopyProjectPanel/CopyProjectPanel'
import { CustomDomainPanel } from '@/components/interfaces/Settings/General/CustomDomainConfig/CustomDomainPanel'
import { DeleteProjectPanel } from '@/components/interfaces/Settings/General/DeleteProjectPanel/DeleteProjectPanel'
import { General } from '@/components/interfaces/Settings/General/General'
import { NetworkBansPanel } from '@/components/interfaces/Settings/General/NetworkBansPanel'
import { PauseStackProjectPanel } from '@/components/interfaces/Settings/General/PauseStackProjectPanel'
import { ProjectServicesPanel } from '@/components/interfaces/Settings/General/ProjectServicesPanel'
import { MoveProjectPanel } from '@/components/interfaces/Settings/General/TransferProjectPanel/MoveProjectPanel'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import SettingsLayout from '@/components/layouts/ProjectSettingsLayout/SettingsLayout'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { NextPageWithLayout } from '@/types'

const ProjectSettings: NextPageWithLayout = () => {
  const { data: project } = useSelectedProjectQuery()

  const isBranch = !!project?.parent_project_ref

  return (
    <>
      <PageHeader size="small">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Project Settings</PageHeaderTitle>
            <PageHeaderDescription>
              General configuration, domains, ownership, and lifecycle
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="small">
        <General />
        <ProjectServicesPanel />
        {!isBranch && <CustomDomainPanel />}
        {!isBranch && <CloudflareCachePanel />}
        <NetworkBansPanel />
        <PauseStackProjectPanel />
        {!isBranch && <CopyProjectPanel />}
        {!isBranch && <MoveProjectPanel />}
        {!isBranch && <DeleteProjectPanel />}
      </PageContainer>
    </>
  )
}

ProjectSettings.getLayout = (page) => (
  <DefaultLayout>
    <SettingsLayout title="General">{page}</SettingsLayout>
  </DefaultLayout>
)
export default ProjectSettings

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
import { CronEntryPanel } from '@/components/interfaces/Settings/General/CronEntryPanel'
import { CustomDomainPanel } from '@/components/interfaces/Settings/General/CustomDomainConfig/CustomDomainPanel'
import { DeleteProjectPanel } from '@/components/interfaces/Settings/General/DeleteProjectPanel/DeleteProjectPanel'
import { General } from '@/components/interfaces/Settings/General/General'
import { PauseStackProjectPanel } from '@/components/interfaces/Settings/General/PauseStackProjectPanel'
import { ProjectServicesPanel } from '@/components/interfaces/Settings/General/ProjectServicesPanel'
import { MoveProjectPanel } from '@/components/interfaces/Settings/General/TransferProjectPanel/MoveProjectPanel'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import SettingsLayout from '@/components/layouts/ProjectSettingsLayout/SettingsLayout'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { IS_PHP_EDITION } from '@/lib/edition'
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
        {/* These are about containers and proxies, which the edition for shared hosting has none of */}
        {!IS_PHP_EDITION && (
          <>
            <ProjectServicesPanel />
            {!isBranch && <CustomDomainPanel />}
            <PauseStackProjectPanel />
            {!isBranch && <CopyProjectPanel />}
            {!isBranch && <MoveProjectPanel />}
          </>
        )}
        {IS_PHP_EDITION && !isBranch && <CronEntryPanel />}
        {!isBranch && <CloudflareCachePanel />}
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

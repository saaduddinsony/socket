import { IS_PLATFORM } from 'common'
import { Alert_Shadcn_, AlertDescription_Shadcn_, AlertTitle_Shadcn_, CriticalIcon } from 'ui'
import { Admonition } from 'ui-patterns'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { DeleteProjectButton } from './DeleteProjectButton'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

export const DeleteProjectPanel = () => {
  const { data: project } = useSelectedProjectQuery()
  const { data: selectedOrganization } = useSelectedOrganizationQuery()

  if (project === undefined) return null

  // Self-hosted: the default project is the server's own database, which also holds the
  // list of organizations and projects. The server refuses to delete it, so do not offer it.
  // `internal_ref` is the ID that never changes. The one in the address can be renamed.
  const internalRef = (project as { internal_ref?: string }).internal_ref ?? project.ref
  if (!IS_PLATFORM && internalRef === 'default') {
    return (
      <PageSection id="delete-project">
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Delete project</PageSectionTitle>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          <Admonition
            type="default"
            title="The default project cannot be deleted"
            description="It is this server's main database and keeps the settings of every other project. Projects you create yourself can be deleted from their own settings."
          />
        </PageSectionContent>
      </PageSection>
    )
  }

  // Self-hosted, a project with a stack of its own: Studio cannot back it up yet
  const hasOwnStack = (project as { stack_kind?: string }).stack_kind === 'stack'

  const title = hasOwnStack
    ? 'Deleting this project stops its database, Auth, API and storage at once.'
    : selectedOrganization?.managed_by === 'vercel-marketplace'
      ? 'Deleting this project will also remove your database and uninstall the resource on Vercel.'
      : 'Deleting this project will also remove your database.'
  const description = hasOwnStack
    ? 'Download a backup from Database, Backups first if you want to keep anything. This project\u2019s data and its backups stay on the server for 7 days and are then removed for good. During those days it can only be brought back by hand on the server, not from Studio.'
    : selectedOrganization?.managed_by === 'vercel-marketplace'
      ? 'Make sure you have made a backup if you want to keep your data, and that no Vercel project is connected to this resource.'
      : 'Make sure you have made a backup if you want to keep your data.'

  return (
    <PageSection id="delete-project">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Delete project</PageSectionTitle>
          <PageSectionDescription>
            Permanently remove your project and its database
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        <Alert_Shadcn_ variant="destructive">
          <CriticalIcon />
          <AlertTitle_Shadcn_>{title}</AlertTitle_Shadcn_>
          <AlertDescription_Shadcn_>{description}</AlertDescription_Shadcn_>
          <div className="mt-2">
            <DeleteProjectButton />
          </div>
        </Alert_Shadcn_>
      </PageSectionContent>
    </PageSection>
  )
}

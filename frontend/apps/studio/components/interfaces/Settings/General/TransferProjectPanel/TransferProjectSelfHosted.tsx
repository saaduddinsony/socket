import { ArrowRightLeft, Info } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  WarningIcon,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useProjectTransferMutation } from '@/data/projects/project-transfer-mutation'
import { useProjectTransferPreviewQuery } from '@/data/projects/project-transfer-preview-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: move a project to another organization of this server. */
export const TransferProjectSelfHosted = () => {
  const { data: project } = useSelectedProjectQuery()
  const [isOpen, setIsOpen] = useState(false)
  const [target, setTarget] = useState<string>()

  const { data: allOrganizations } = useOrganizationsQuery()
  const organizations = (allOrganizations ?? []).filter(
    (organization) => organization.id !== project?.organization_id
  )

  const {
    data: preview,
    error: previewError,
    isPending: isPreviewPending,
  } = useProjectTransferPreviewQuery(
    { projectRef: project?.ref, targetOrganizationSlug: target },
    { enabled: isOpen && !!target }
  )
  const { mutate: transfer, isPending: isTransferring } = useProjectTransferMutation({
    onSuccess: () => {
      const name = organizations.find((organization) => organization.slug === target)?.name
      toast.success(`${project?.name} now belongs to ${name ?? 'the other organization'}`)
      close()
    },
    onError: (failure) => toast.error(failure.message),
  })

  const close = () => {
    setIsOpen(false)
    setTarget(undefined)
  }

  // The default project is the server's own database and stays where it is
  const internalRef = (project as { internal_ref?: string } | undefined)?.internal_ref ?? project?.ref
  if (!project || internalRef === 'default') return null

  return (
    <PageSection id="transfer-project">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Transfer project</PageSectionTitle>
          <PageSectionDescription>
            Move this project to another organization on this server
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>
      <PageSectionContent>
        <div className="flex flex-col gap-3 rounded-md border border-default bg-surface-100 p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-foreground-light">
            {organizations.length === 0
              ? 'There is no other organization yet. Create one from the organization menu first.'
              : 'The project keeps its ID, addresses, keys and data. Only the people who can see it change.'}
          </p>
          <Button
            type="default"
            className="shrink-0"
            icon={<ArrowRightLeft />}
            disabled={organizations.length === 0}
            onClick={() => setIsOpen(true)}
          >
            Transfer project
          </Button>
        </div>
      </PageSectionContent>

      <ConfirmationModal
        visible={isOpen}
        loading={isTransferring}
        title={`Transfer ${project.name}`}
        confirmLabel="Transfer project"
        confirmLabelLoading="Transferring"
        disabled={!target || !preview?.valid}
        onCancel={close}
        onConfirm={() =>
          target && transfer({ projectRef: project.ref, targetOrganizationSlug: target })
        }
      >
        <div className="flex flex-col gap-4">
          <label className="flex flex-col gap-2">
            <span className="text-sm text-foreground">Move it to</span>
            <Select_Shadcn_ value={target} onValueChange={setTarget}>
              <SelectTrigger_Shadcn_ aria-label="Organization to move the project to">
                <SelectValue_Shadcn_ placeholder="Choose an organization" />
              </SelectTrigger_Shadcn_>
              <SelectContent_Shadcn_>
                {organizations.map((organization) => (
                  <SelectItem_Shadcn_ key={organization.slug} value={organization.slug}>
                    {organization.name}
                  </SelectItem_Shadcn_>
                ))}
              </SelectContent_Shadcn_>
            </Select_Shadcn_>
          </label>

          {target && isPreviewPending && !previewError && (
            <p className="text-sm text-foreground-light">Checking what this changes…</p>
          )}
          {previewError && (
            <Admonition
              type="warning"
              title="The transfer could not be checked"
              description={previewError.message}
            />
          )}
          {preview && preview.errors.length > 0 && (
            <Admonition
              type="warning"
              title="This project cannot be moved there"
              description={preview.errors.map((error) => error.message).join(' ')}
            />
          )}
          {preview?.valid && (
            <ul className="flex flex-col gap-3 text-sm text-foreground-light">
              {preview.warnings.map((warning) => (
                <li key={warning.key} className="flex items-start gap-2">
                  <WarningIcon className="mt-0.5 shrink-0" />
                  <span>{warning.message}</span>
                </li>
              ))}
              {preview.info.map((info) => (
                <li key={info.key} className="flex items-start gap-2">
                  <Info size={16} className="mt-0.5 shrink-0 text-foreground-lighter" />
                  <span>{info.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </ConfirmationModal>
    </PageSection>
  )
}

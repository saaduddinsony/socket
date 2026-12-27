import { useParams } from 'common'
import { ArrowRightLeft } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { ShimmeringLoader } from 'ui-patterns/ShimmeringLoader'

import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useProjectTransferMutation } from '@/data/projects/project-transfer-mutation'
import { useProjectTransferPreviewQuery } from '@/data/projects/project-transfer-preview-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: move a project to another organization of this server. */
export const MoveProjectPanel = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const [isOpen, setIsOpen] = useState(false)
  const [target, setTarget] = useState<string>()

  const { data: organizations, isPending: isLoadingOrganizations } = useOrganizationsQuery({
    enabled: isOpen,
  })
  const others = (organizations ?? []).filter((org) => org.id !== project?.organization_id)
  const targetName = others.find((org) => org.slug === target)?.name

  const {
    data: preview,
    error: previewError,
    isFetching: isChecking,
  } = useProjectTransferPreviewQuery(
    { projectRef: project?.ref, targetOrganizationSlug: target },
    { enabled: isOpen && target !== undefined }
  )

  const {
    mutate: transferProject,
    isPending: isMoving,
    error: transferError,
    reset,
  } = useProjectTransferMutation({
    onSuccess: () => {
      setIsOpen(false)
      toast.success(`The project is in ${targetName} now`)
    },
    // Shown in the dialog
    onError: () => {},
  })

  if (project === undefined) return null
  const isDefault = ref === 'default' || project.ref === 'default'

  const open = () => {
    reset()
    setTarget(undefined)
    setIsOpen(true)
  }

  const problem =
    transferError?.message ??
    previewError?.message ??
    (preview && !preview.valid ? preview.errors.map((error) => error.message).join(' ') : undefined)
  const remarks = preview?.valid ? [...preview.warnings, ...preview.info] : []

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
            {isDefault
              ? 'The default project is this server itself, so it stays in the first organization. Projects you create can be moved.'
              : 'Its address, API keys and data stay the same, and apps that use it keep working.'}
          </p>
          {!isDefault && (
            <Button type="default" className="shrink-0" icon={<ArrowRightLeft />} onClick={open}>
              Transfer project
            </Button>
          )}
        </div>
      </PageSectionContent>

      <ConfirmationModal
        visible={isOpen}
        loading={isMoving}
        title={`Transfer ${project.name}`}
        confirmLabel="Transfer project"
        confirmLabelLoading="Transferring project"
        disabled={!target || isChecking || !preview?.valid}
        onCancel={() => setIsOpen(false)}
        onConfirm={() =>
          transferProject({ projectRef: project.ref, targetOrganizationSlug: target })
        }
      >
        <div className="space-y-3 text-sm text-foreground-light">
          {isLoadingOrganizations ? (
            <ShimmeringLoader />
          ) : others.length === 0 ? (
            <p>
              There is no other organization on this server yet.{' '}
              <Link href="/new" className="text-foreground underline">
                Create one
              </Link>
              , then transfer the project to it.
            </p>
          ) : (
            <div className="space-y-2">
              <label htmlFor="transfer-target" className="text-foreground">
                Organization to move it to
              </label>
              <Select_Shadcn_
                value={target ?? ''}
                onValueChange={(slug) => {
                  reset()
                  setTarget(slug)
                }}
              >
                <SelectTrigger_Shadcn_ id="transfer-target">
                  <SelectValue_Shadcn_ placeholder="Choose an organization" />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {others.map((org) => (
                    <SelectItem_Shadcn_ key={org.id} value={org.slug}>
                      {org.name}
                    </SelectItem_Shadcn_>
                  ))}
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
          )}

          {remarks.map((remark) => (
            <p key={remark.key}>{remark.message}</p>
          ))}
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
        </div>
      </ConfirmationModal>
    </PageSection>
  )
}

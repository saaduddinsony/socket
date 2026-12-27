import { useParams } from 'common'
import { Check, CircleAlert, Copy, Loader2 } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import {
  Button,
  cn,
  Input_Shadcn_,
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

import { copyStepStates, type CopyStepState } from './CopyProjectPanel.utils'
import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import {
  useProjectCopyMutation,
  useProjectCopyQuery,
  type ProjectCopy,
} from '@/data/projects/project-copy-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: make a second project with the same data. */
export const CopyProjectPanel = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { data: status, error: statusError } = useProjectCopyQuery(ref)
  const { data: organizations } = useOrganizationsQuery()
  const copyProject = useProjectCopyMutation(ref)

  const [isOpen, setIsOpen] = useState(false)
  const [name, setName] = useState('')
  const [organization, setOrganization] = useState<string>()
  const [dismissed, setDismissed] = useState<string>()

  if (project === undefined) return null

  const own = organizations?.find((org) => org.id === project.organization_id)
  const copy = status?.copy
  const isRunning = copy?.state === 'running'
  // An old result is no news: it goes when it is closed, or after a day
  const isRecent =
    !!copy?.finishedAt && Date.now() - new Date(copy.finishedAt).getTime() < 24 * 60 * 60 * 1000
  const shown = copy && (isRunning || (isRecent && dismissed !== copy.id)) ? copy : undefined
  const problem = statusError?.message ?? (isRunning ? undefined : status?.problem)

  const open = () => {
    copyProject.reset()
    setName(`${project.name} copy`.slice(0, 100))
    setOrganization(own?.slug)
    setIsOpen(true)
  }

  const start = () => {
    if (!name.trim()) return
    copyProject.mutate(
      { name: name.trim(), organizationSlug: organization },
      { onSuccess: () => setIsOpen(false) }
    )
  }

  return (
    <PageSection id="copy-project">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Copy project</PageSectionTitle>
          <PageSectionDescription>
            Make a second project with the same data, to try something out or start from
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        <div className="rounded-md border border-default bg-surface-100">
          <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-foreground-light">
              {problem ??
                'The copy gets an address and keys of its own. This project keeps running and does not change.'}
            </p>
            <Button
              type="default"
              className="shrink-0"
              icon={<Copy />}
              disabled={!status || !!problem || isRunning}
              onClick={open}
            >
              Copy project
            </Button>
          </div>
          {shown && <CopyProgress copy={shown} onDismiss={() => setDismissed(shown.id)} />}
        </div>
      </PageSectionContent>

      <ConfirmationModal
        visible={isOpen}
        loading={copyProject.isPending}
        title={`Copy ${project.name}`}
        confirmLabel="Copy project"
        confirmLabelLoading="Starting"
        disabled={!name.trim()}
        onCancel={() => setIsOpen(false)}
        onConfirm={start}
      >
        <div className="space-y-4 text-sm text-foreground-light">
          <div className="space-y-2">
            <label htmlFor="copy-name" className="text-foreground">
              Name of the new project
            </label>
            <Input_Shadcn_
              id="copy-name"
              value={name}
              maxLength={100}
              autoComplete="off"
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || copyProject.isPending) return
                event.preventDefault()
                start()
              }}
            />
          </div>
          {(organizations?.length ?? 0) > 1 && (
            <div className="space-y-2">
              <label htmlFor="copy-organization" className="text-foreground">
                Organization
              </label>
              <Select_Shadcn_ value={organization ?? ''} onValueChange={setOrganization}>
                <SelectTrigger_Shadcn_ id="copy-organization">
                  <SelectValue_Shadcn_ placeholder="Choose an organization" />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {organizations!.map((org) => (
                    <SelectItem_Shadcn_ key={org.id} value={org.slug}>
                      {org.name}
                    </SelectItem_Shadcn_>
                  ))}
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
          )}
          <div className="space-y-1">
            <p className="text-foreground">What comes along</p>
            <p>
              Tables with their rows, users, files, Vault secrets, server functions, sign-in
              settings and database roles.
            </p>
          </div>
          <div className="space-y-1">
            <p className="text-foreground">What is different in the copy</p>
            <ul className="list-disc space-y-1 pl-4">
              <li>It has new API keys, so an app has to be given them.</li>
              <li>Scheduled jobs are switched off, so that nothing runs twice.</li>
              <li>Database roles you made have no password until you set one.</li>
              <li>
                Triggers that call other services still do, whenever a row in the copy changes.
              </li>
              <li>Backups, branches, webhooks and a custom domain stay with this project.</li>
              {ref === 'default' && (
                <>
                  <li>
                    Server functions are saved in the copy, but for now they only run in the
                    default project.
                  </li>
                  <li>AI sources, knowledge bases and agents stay with this project.</li>
                </>
              )}
            </ul>
          </div>
          <p>
            It takes as much disk space as this project, and about 250 MB of memory while it runs.
          </p>
          {copyProject.error && (
            <p role="alert" className="text-destructive">
              {copyProject.error.message}
            </p>
          )}
        </div>
      </ConfirmationModal>
    </PageSection>
  )
}

const CopyProgress = ({ copy, onDismiss }: { copy: ProjectCopy; onDismiss: () => void }) => (
  <div className="space-y-3 border-t border-default p-4 text-sm" aria-live="polite">
    {copy.state === 'done' ? (
      <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-foreground">
            <Check size={16} className="shrink-0 text-brand" aria-hidden />
            <span>{copy.name} is ready.</span>
          </p>
          <div className="flex gap-2">
            <Button type="text" onClick={onDismiss}>
              Dismiss
            </Button>
            <Button asChild type="default">
              <Link href={`/project/${copy.targetId}`}>Open the copy</Link>
            </Button>
          </div>
        </div>
        {copy.notes.map((note) => (
          <p key={note} className="text-warning">
            {note}
          </p>
        ))}
      </>
    ) : copy.state === 'failed' ? (
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p role="alert" className="flex min-w-0 flex-1 items-start gap-2 text-destructive">
          <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">
            {copy.name} could not be made. {copy.error}
          </span>
        </p>
        <Button type="text" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    ) : (
      <>
        <p className="text-foreground">Making {copy.name}. You can leave this page.</p>
        <ol className="space-y-2">
          {copyStepStates(copy).map((step) => (
            <li
              key={step.key}
              className={cn(
                'flex items-center gap-2',
                step.state === 'waiting' ? 'text-foreground-lighter' : 'text-foreground-light'
              )}
            >
              <StepIcon state={step.state} />
              <span>{step.label}</span>
              {step.percent !== null && <span className="tabular-nums">{step.percent}%</span>}
            </li>
          ))}
        </ol>
      </>
    )}
  </div>
)

const StepIcon = ({ state }: { state: CopyStepState['state'] }) =>
  state === 'done' ? (
    <Check size={14} className="shrink-0 text-brand" aria-label="Done" />
  ) : state === 'running' ? (
    <Loader2 size={14} className="shrink-0 animate-spin" aria-label="Running" />
  ) : (
    <span className="mx-1 size-1.5 shrink-0 rounded-full bg-border-strong" aria-label="Waiting" />
  )

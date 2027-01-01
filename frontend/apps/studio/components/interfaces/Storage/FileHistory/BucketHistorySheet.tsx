import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Checkbox_Shadcn_,
  Input_Shadcn_,
  Label_Shadcn_,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetSection,
  SheetTitle,
} from 'ui'
import { Admonition } from 'ui-patterns'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import {
  type BucketHistory,
  type CleanupPreview,
  type CleanupRule,
  type CleanupState,
  type DeletedFile,
  describePreview,
  describeRule,
  historyKeys,
  historyRequest,
  ruleChanged,
  statusLabel,
  whenText,
} from './FileHistory.utils'
import { formatBytes } from '@/lib/helpers'

type Props = {
  projectRef: string
  bucketId: string
  open: boolean
  canWrite: boolean
  onOpenChange: (open: boolean) => void
  /** A file came back or changed: the file list has to be read again */
  onFilesChanged: () => void
}

const DEFAULT_FORM = { enabled: true, days: 30, keepSome: true, keep: 3 }

export const BucketHistorySheet = ({
  projectRef,
  bucketId,
  open,
  canWrite,
  onOpenChange,
  onFilesChanged,
}: Props) => {
  const queryClient = useQueryClient()
  const [confirmStatus, setConfirmStatus] = useState<'ENABLED' | 'SUSPENDED' | null>(null)

  const { data: history, error: historyError } = useQuery({
    queryKey: historyKeys.bucket(projectRef, bucketId),
    queryFn: () => historyRequest<BucketHistory>(projectRef, bucketId, 'versioning'),
    enabled: open,
  })
  const keeps = history?.available === true && history.status !== 'DISABLED'

  const { data: deleted } = useQuery({
    queryKey: historyKeys.deleted(projectRef, bucketId),
    queryFn: () => historyRequest<{ files: DeletedFile[] }>(projectRef, bucketId, 'deleted'),
    enabled: open && keeps,
  })

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: historyKeys.bucket(projectRef, bucketId) })

  const { mutate: setStatus, isPending: isSettingStatus } = useMutation({
    mutationFn: (status: 'ENABLED' | 'SUSPENDED') =>
      historyRequest(projectRef, bucketId, 'versioning', { method: 'PUT', body: { status } }),
    onSuccess: (_data, status) => {
      toast.success(
        status === 'ENABLED'
          ? 'Old versions are kept from now on'
          : 'Paused. Versions kept so far stay.'
      )
      setConfirmStatus(null)
      refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const { mutate: bringBack, variables: bringingBack } = useMutation({
    mutationFn: (file: DeletedFile) =>
      historyRequest(projectRef, bucketId, 'deleted', {
        method: 'POST',
        body: { path: file.path, markerVersionId: file.markerVersionId },
      }),
    onSuccess: (_data, file) => {
      toast.success(`${file.path} is back`)
      refresh()
      onFilesChanged()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex flex-col gap-y-0 overflow-y-auto">
        <SheetHeader>
          <SheetTitle>File history of “{bucketId}”</SheetTitle>
          <SheetDescription>
            Keep the earlier version when a file is replaced or deleted, and get it back later.
          </SheetDescription>
        </SheetHeader>

        {historyError && (
          <SheetSection>
            <Admonition type="warning" title="File history could not be read">
              {(historyError as Error).message}
            </Admonition>
          </SheetSection>
        )}

        {history?.available === false && (
          <SheetSection>
            <Admonition type="default" title="Not available for this project yet">
              This project’s Storage service was started before Socket could keep old versions,
              and it runs without that ability. Nothing is kept here. Projects created on this
              version of Socket, and the default project, have it.
            </Admonition>
          </SheetSection>
        )}

        {history?.available === true && (
          <>
            <SheetSection className="space-y-3">
              <div className="flex items-center justify-between gap-x-4">
                <div className="flex items-center gap-x-2">
                  <h3 className="text-sm text-foreground">Keep old versions</h3>
                  <Badge variant={history.status === 'ENABLED' ? 'success' : 'default'}>
                    {statusLabel(history.status)}
                  </Badge>
                </div>
                {history.status === 'ENABLED' ? (
                  <Button
                    type="default"
                    disabled={!canWrite}
                    onClick={() => setConfirmStatus('SUSPENDED')}
                  >
                    Pause
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    disabled={!canWrite}
                    onClick={() => setConfirmStatus('ENABLED')}
                  >
                    {history.status === 'SUSPENDED' ? 'Turn on again' : 'Turn on'}
                  </Button>
                )}
              </div>
              <p className="text-sm text-foreground-light">
                {history.status === 'DISABLED' &&
                  'Off: replacing a file overwrites it, and a deleted file is gone.'}
                {history.status === 'ENABLED' &&
                  'On: replacing or deleting a file keeps the earlier one. Open a file to see its versions.'}
                {history.status === 'SUSPENDED' &&
                  'Paused: versions kept so far stay and can be restored, but new changes overwrite again.'}
              </p>
              {history.status !== 'DISABLED' && (
                <p className="text-sm text-foreground-light">
                  {history.usage.versions === 0
                    ? 'No old versions are stored yet.'
                    : `${history.usage.versions.toLocaleString()} old ${
                        history.usage.versions === 1 ? 'version takes' : 'versions take'
                      } ${formatBytes(history.usage.bytes)} of disk space.`}
                </p>
              )}
            </SheetSection>

            {keeps && (
              <SheetSection className="space-y-3 border-t">
                <h3 className="text-sm text-foreground">Deleted files</h3>
                {(deleted?.files.length ?? 0) === 0 ? (
                  <p className="text-sm text-foreground-light">
                    No deleted file is waiting here. A file deleted while versions are kept shows
                    up in this list and can be brought back.
                  </p>
                ) : (
                  <ul className="divide-y rounded-md border">
                    {deleted!.files.map((file) => (
                      <li
                        key={file.markerVersionId}
                        className="flex items-center justify-between gap-x-3 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm text-foreground" title={file.path}>
                            {file.path}
                          </p>
                          <p className="text-xs text-foreground-lighter">
                            Deleted {whenText(file.deletedAt)}
                          </p>
                        </div>
                        <Button
                          type="default"
                          disabled={!canWrite}
                          loading={bringingBack?.markerVersionId === file.markerVersionId}
                          onClick={() => bringBack(file)}
                        >
                          Bring back
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </SheetSection>
            )}

            {keeps && (
              <CleanupRuleSection
                projectRef={projectRef}
                bucketId={bucketId}
                canWrite={canWrite}
                onSaved={refresh}
              />
            )}
          </>
        )}

        <ConfirmationModal
          visible={confirmStatus !== null}
          loading={isSettingStatus}
          title={
            confirmStatus === 'ENABLED'
              ? `Keep old versions in “${bucketId}”?`
              : `Pause keeping old versions in “${bucketId}”?`
          }
          confirmLabel={confirmStatus === 'ENABLED' ? 'Keep old versions' : 'Pause'}
          onCancel={() => setConfirmStatus(null)}
          onConfirm={() => confirmStatus && setStatus(confirmStatus)}
        >
          {confirmStatus === 'ENABLED' ? (
            <div className="space-y-2 text-sm text-foreground-light">
              <p>
                From now on, replacing or deleting a file in this bucket keeps the earlier one.
                Files that are here already are not changed.
              </p>
              <p>
                Kept versions take disk space until you delete them or a clean-up rule does. You
                can pause this later, but a bucket never goes back to “off”.
              </p>
            </div>
          ) : (
            <p className="text-sm text-foreground-light">
              Versions kept so far stay and can still be restored. New changes to a file overwrite
              it again, and a delete removes the newest content for good.
            </p>
          )}
        </ConfirmationModal>
      </SheetContent>
    </Sheet>
  )
}

const CleanupRuleSection = ({
  projectRef,
  bucketId,
  canWrite,
  onSaved,
}: {
  projectRef: string
  bucketId: string
  canWrite: boolean
  onSaved: () => void
}) => {
  const queryClient = useQueryClient()
  const [form, setForm] = useState<typeof DEFAULT_FORM | null>(null)
  const [preview, setPreview] = useState<{ rule: CleanupRule; result: CleanupPreview } | null>(null)
  const [confirming, setConfirming] = useState<'save' | 'remove' | null>(null)

  const { data: state } = useQuery({
    queryKey: historyKeys.cleanup(projectRef, bucketId),
    queryFn: () => historyRequest<CleanupState>(projectRef, bucketId, 'cleanup'),
  })
  const saved = state?.rule ?? null

  // Until someone edits, the form shows the saved rule, or the suggestion for a new one
  const shown =
    form ??
    (saved
      ? { enabled: saved.enabled, days: saved.days, keepSome: saved.keep !== null, keep: saved.keep ?? 3 }
      : DEFAULT_FORM)
  const rule: CleanupRule = {
    enabled: shown.enabled,
    days: shown.days,
    keep: shown.keepSome ? shown.keep : null,
  }
  const valid =
    Number.isInteger(rule.days) &&
    rule.days >= 1 &&
    rule.days <= 3650 &&
    (rule.keep === null || (Number.isInteger(rule.keep) && rule.keep >= 1 && rule.keep <= 100))
  const previewIsCurrent =
    preview !== null && preview.rule.days === rule.days && preview.rule.keep === rule.keep
  const changed = ruleChanged(saved, rule)

  const edit = (patch: Partial<typeof DEFAULT_FORM>) => setForm({ ...shown, ...patch })
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: historyKeys.cleanup(projectRef, bucketId) })
    onSaved()
  }

  const { mutate: runPreview, isPending: isPreviewing } = useMutation({
    mutationFn: (candidate: CleanupRule) =>
      historyRequest<{ preview: CleanupPreview }>(projectRef, bucketId, 'cleanup', {
        method: 'POST',
        body: candidate,
      }),
    onSuccess: (data, candidate) => setPreview({ rule: candidate, result: data.preview }),
    onError: (error: Error) => toast.error(error.message),
  })

  const { mutate: save, isPending: isSaving } = useMutation({
    mutationFn: (candidate: CleanupRule) =>
      historyRequest(projectRef, bucketId, 'cleanup', {
        method: 'PUT',
        body: { ...candidate, replaceOtherRules: (state?.otherRules ?? 0) > 0 },
      }),
    onSuccess: (_data, candidate) => {
      toast.success(candidate.enabled ? 'Clean-up rule saved' : 'Rule saved, switched off')
      setConfirming(null)
      setForm(null)
      invalidate()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const { mutate: remove, isPending: isRemoving } = useMutation({
    mutationFn: () => historyRequest(projectRef, bucketId, 'cleanup', { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Clean-up rule removed. Old versions are kept until you delete them.')
      setConfirming(null)
      setForm(null)
      setPreview(null)
      invalidate()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <SheetSection className="space-y-4 border-t">
      <div className="space-y-1">
        <div className="flex items-center gap-x-2">
          <h3 className="text-sm text-foreground">Clean-up rule</h3>
          <Badge variant={saved?.enabled ? 'warning' : 'default'}>
            {saved ? (saved.enabled ? 'Deleting old versions' : 'Saved, switched off') : 'None'}
          </Badge>
        </div>
        <p className="text-sm text-foreground-light">
          {saved?.enabled
            ? describeRule(saved)
            : 'Nothing is deleted automatically. Old versions stay until you delete them yourself.'}
        </p>
        <p className="text-sm text-foreground-light">
          A rule only ever deletes old versions. The current content of a file is never touched.
          Storage applies it about once a day, and what it deletes cannot be brought back.
        </p>
      </div>

      {(state?.otherRules ?? 0) > 0 && (
        <Admonition type="warning" title="More rules were set outside the dashboard">
          This bucket has {state!.otherRules} more clean-up{' '}
          {state!.otherRules === 1 ? 'rule' : 'rules'}, set through the API. The dashboard shows one
          rule. Saving here replaces all of them with it.
        </Admonition>
      )}

      {state?.run?.lastRunAt && (
        <p className="text-xs text-foreground-lighter">
          Last run {whenText(state.run.lastRunAt)}
          {state.run.versionsDeleted !== null &&
            `: ${state.run.versionsDeleted.toLocaleString()} old ${
              state.run.versionsDeleted === 1 ? 'version' : 'versions'
            } deleted (${formatBytes(state.run.bytesDeleted ?? 0)})`}
          {state.run.lastError ? `. It reported: ${state.run.lastError}` : '.'}
        </p>
      )}

      <div className="space-y-3 rounded-md border p-3">
        <div className="flex items-center gap-x-2">
          <Checkbox_Shadcn_
            id="cleanup-enabled"
            checked={shown.enabled}
            disabled={!canWrite}
            onCheckedChange={(value) => edit({ enabled: value === true })}
          />
          <Label_Shadcn_ htmlFor="cleanup-enabled" className="text-sm">
            Delete old versions automatically
          </Label_Shadcn_>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-foreground-light">
          <Label_Shadcn_ htmlFor="cleanup-days">Delete an old version</Label_Shadcn_>
          <Input_Shadcn_
            id="cleanup-days"
            type="number"
            min={1}
            max={3650}
            className="w-20"
            disabled={!canWrite}
            value={Number.isNaN(shown.days) ? '' : shown.days}
            onChange={(event) => edit({ days: event.target.valueAsNumber })}
          />
          <span>days after a newer version replaced it</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-foreground-light">
          <Checkbox_Shadcn_
            id="cleanup-keep-some"
            checked={shown.keepSome}
            disabled={!canWrite}
            onCheckedChange={(value) => edit({ keepSome: value === true })}
          />
          <Label_Shadcn_ htmlFor="cleanup-keep-some">But always keep the newest</Label_Shadcn_>
          <Input_Shadcn_
            aria-label="Old versions to always keep"
            type="number"
            min={1}
            max={100}
            className="w-20"
            disabled={!canWrite || !shown.keepSome}
            value={Number.isNaN(shown.keep) ? '' : shown.keep}
            onChange={(event) => edit({ keep: event.target.valueAsNumber })}
          />
          <span>old versions of each file</span>
        </div>
        {!valid && (
          <p className="text-sm text-destructive">
            Days is a whole number from 1 to 3650, versions to keep from 1 to 100.
          </p>
        )}

        {previewIsCurrent && (
          <Admonition
            type={preview!.result.versions > 0 ? 'warning' : 'default'}
            title={describePreview(preview!.result)}
          >
            <div className="space-y-1">
              {preview!.result.examples.length > 0 && (
                <ul className="list-disc pl-4">
                  {preview!.result.examples.map((example) => (
                    <li key={example.path} className="break-all">
                      {example.path}: {example.versions}{' '}
                      {example.versions === 1 ? 'version' : 'versions'},{' '}
                      {formatBytes(example.bytes)}
                    </li>
                  ))}
                </ul>
              )}
              <p>
                The bucket holds {preview!.result.totalVersions.toLocaleString()} old{' '}
                {preview!.result.totalVersions === 1 ? 'version' : 'versions'} (
                {formatBytes(preview!.result.totalBytes)}) in all. Later the rule also deletes
                versions as they reach the age you set.
              </p>
            </div>
          </Admonition>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="default"
            disabled={!valid}
            loading={isPreviewing}
            onClick={() => runPreview(rule)}
          >
            Show what it would delete
          </Button>
          <Button
            type="primary"
            disabled={!canWrite || !valid || !changed || (rule.enabled && !previewIsCurrent)}
            onClick={() => (rule.enabled ? setConfirming('save') : save(rule))}
            loading={isSaving && confirming === null}
          >
            Save rule
          </Button>
          {saved && (
            <Button type="text" disabled={!canWrite} onClick={() => setConfirming('remove')}>
              Remove rule
            </Button>
          )}
        </div>
        {rule.enabled && valid && changed && !previewIsCurrent && (
          <p className="text-xs text-foreground-lighter">
            Look at what the rule would delete before you save it.
          </p>
        )}
      </div>

      <ConfirmationModal
        visible={confirming === 'save'}
        variant="warning"
        loading={isSaving}
        title="Save this clean-up rule?"
        confirmLabel="Save and let it delete"
        onCancel={() => setConfirming(null)}
        onConfirm={() => save(rule)}
      >
        <div className="space-y-2 text-sm text-foreground-light">
          <p>{describeRule(rule)}</p>
          {previewIsCurrent && <p>{describePreview(preview!.result)}</p>}
          <p>Deleted versions cannot be brought back. Current files are not touched.</p>
        </div>
      </ConfirmationModal>

      <ConfirmationModal
        visible={confirming === 'remove'}
        loading={isRemoving}
        title="Remove the clean-up rule?"
        confirmLabel="Remove rule"
        onCancel={() => setConfirming(null)}
        onConfirm={() => remove()}
      >
        <p className="text-sm text-foreground-light">
          Nothing is deleted by removing it. From then on old versions stay until you delete them
          yourself.
        </p>
      </ConfirmationModal>
    </SheetSection>
  )
}

import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useParams } from 'common'
import { useDebounce } from '@uidotdev/usehooks'
import { Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Input_Shadcn_,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetSection,
  SheetTitle,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { Input } from 'ui-patterns/DataInputs/Input'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { describePreview, describeRule, readWholeNumber } from './FileVersions.utils'
import AlertError from '@/components/ui/AlertError'
import {
  useBucketVersionsQuery,
  useCleanUpPreviewQuery,
  useDeletedFilesQuery,
  useRemoveCleanUpMutation,
  useRestoreVersionMutation,
  useSaveCleanUpMutation,
  useSetVersioningMutation,
} from '@/data/storage/bucket-versions-query'
import type { Bucket } from '@/data/storage/buckets-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import type { BucketVersions } from '@/lib/api/self-hosted/storage-versions'
import { formatBytes } from '@/lib/helpers'
import { useStorageExplorerStateSnapshot } from '@/state/storage-explorer'

const MAX_DAYS = 3650
const MAX_KEEP = 100

type SectionProps = {
  bucketId: string
  versions: BucketVersions
  canEdit: boolean
}

const KeepVersions = ({ bucketId, versions, canEdit }: SectionProps) => {
  const { ref: projectRef } = useParams()
  const [confirmPause, setConfirmPause] = useState(false)
  const { mutate: setVersioning, isPending } = useSetVersioningMutation({
    projectRef,
    bucketId,
  })
  const on = versions.status === 'ENABLED'
  const { count, bytes } = versions.oldVersions

  const change = (next: boolean) =>
    setVersioning(
      { on: next },
      {
        onSuccess: () => {
          setConfirmPause(false)
          toast.success(next ? 'Old versions are kept from now on' : 'Old versions are paused')
        },
      }
    )

  return (
    <SheetSection className="flex flex-col gap-y-3">
      <div className="flex items-start justify-between gap-x-6">
        <div className="space-y-1">
          <label htmlFor="keep-versions" className="text-sm text-foreground">
            Keep old versions
          </label>
          <p className="text-sm text-foreground-light">
            When a file is replaced or deleted, the copy that was there stays and can be brought
            back.
          </p>
        </div>
        <Switch
          id="keep-versions"
          size="large"
          checked={on}
          disabled={!canEdit || isPending}
          onCheckedChange={(next) => (next ? change(true) : setConfirmPause(true))}
        />
      </div>
      {versions.status !== 'DISABLED' && (
        <p className="text-sm text-foreground-light">
          {count === 0
            ? 'No old versions yet.'
            : `${count.toLocaleString('en-US')} old ${count === 1 ? 'version takes' : 'versions take'} ${formatBytes(bytes)}.`}
        </p>
      )}
      {versions.status === 'SUSPENDED' && (
        <Admonition
          type="warning"
          title="Old versions are paused"
          description="Replacing or deleting a file is final again. The versions kept so far stay, and you can bring them back after turning this on."
        />
      )}
      <ConfirmationModal
        visible={confirmPause}
        size="medium"
        title="Pause old versions"
        confirmLabel="Pause"
        loading={isPending}
        onCancel={() => setConfirmPause(false)}
        onConfirm={() => change(false)}
      >
        <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
          <li>From now on, replacing or deleting a file is final.</li>
          <li>
            A copy from before old versions were turned on is also lost when its file is replaced or
            deleted while they are paused.
          </li>
          <li>The other old versions stay until a clean-up rule or a person removes them.</li>
        </ul>
      </ConfirmationModal>
    </SheetSection>
  )
}

const CleanUp = ({ bucketId, versions, canEdit }: SectionProps) => {
  const { ref: projectRef } = useParams()
  const bucket = { projectRef, bucketId }
  const saved = versions.rule
  const [editing, setEditing] = useState(false)
  const [days, setDays] = useState('30')
  const [keep, setKeep] = useState('0')

  const { mutate: save, isPending: isSaving } = useSaveCleanUpMutation(bucket)
  const { mutate: remove, isPending: isRemoving } = useRemoveCleanUpMutation(bucket)

  const parsedDays = readWholeNumber(days, 1, MAX_DAYS)
  const parsedKeep = readWholeNumber(keep, 0, MAX_KEEP)
  const typedDays = useDebounce(parsedDays, 300)
  const typedKeep = useDebounce(parsedKeep, 300)
  const settled = typedDays === parsedDays && typedKeep === parsedKeep
  const rule =
    typedDays === null || typedKeep === null ? null : { days: typedDays, keep: typedKeep }
  const {
    data: preview,
    error: previewError,
    isFetching: isPreviewing,
  } = useCleanUpPreviewQuery(bucket, editing ? rule : null)
  // Only a rule whose effect is on the screen can be saved
  const canSave = settled && rule !== null && preview !== undefined && !isPreviewing

  const startEditing = () => {
    setDays(String(saved?.days ?? 30))
    setKeep(String(saved?.keep ?? 0))
    setEditing(true)
  }

  return (
    <SheetSection className="flex flex-col gap-y-3">
      <div className="space-y-1">
        <p className="text-sm text-foreground">Clean-up rule</p>
        <p className="text-sm text-foreground-light">
          {saved
            ? describeRule(saved)
            : versions.otherRules
              ? 'This bucket has clean-up rules that were set outside the dashboard, for example with an S3 client.'
              : 'There is no rule, so old versions are kept until you remove them.'}{' '}
          The current copy of a file is never removed by a rule.
        </p>
      </div>

      {(saved || versions.otherRules) && !editing && (
        <p className="text-sm text-foreground-lighter">
          {versions.lastCleanUp ? (
            <>
              Last run: <TimestampInfo utcTimestamp={versions.lastCleanUp} className="text-sm" />
            </>
          ) : (
            'It has not run yet. The first run starts within a few minutes, then it runs once a day.'
          )}
        </p>
      )}
      {versions.cleanUpError && !editing && (
        <Admonition
          type="warning"
          title="The last clean-up did not finish"
          description={`Storage tries again by itself. It said: ${versions.cleanUpError}`}
        />
      )}

      {editing ? (
        <form
          className="flex flex-col gap-y-4 rounded-md border bg-surface-100 p-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!canSave || !rule) return
            save(rule, {
              onSuccess: () => {
                setEditing(false)
                toast.success('Clean-up rule saved')
              },
            })
          }}
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="clean-up-days" className="text-sm text-foreground">
                Remove after (days)
              </label>
              <Input_Shadcn_
                id="clean-up-days"
                inputMode="numeric"
                value={days}
                aria-invalid={parsedDays === null}
                onChange={(event) => setDays(event.target.value)}
              />
              {parsedDays === null && (
                <p className="text-sm text-destructive">
                  Enter a whole number from 1 to {MAX_DAYS}.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <label htmlFor="clean-up-keep" className="text-sm text-foreground">
                Always keep the newest
              </label>
              <Input_Shadcn_
                id="clean-up-keep"
                inputMode="numeric"
                value={keep}
                aria-invalid={parsedKeep === null}
                onChange={(event) => setKeep(event.target.value)}
              />
              {parsedKeep === null && (
                <p className="text-sm text-destructive">
                  Enter a whole number from 0 to {MAX_KEEP}.
                </p>
              )}
            </div>
          </div>
          <p className="text-sm text-foreground-light">
            Days are counted from when a version was replaced or its file was deleted, in whole days
            (UTC).
          </p>
          {versions.otherRules && (
            <p className="text-sm text-warning">
              Saving replaces the rules that were set outside the dashboard.
            </p>
          )}
          {previewError ? (
            <p className="text-sm text-destructive">{previewError.message}</p>
          ) : (
            rule &&
            settled &&
            preview && (
              <Admonition
                type={preview.versions > 0 ? 'warning' : 'default'}
                title={
                  preview.versions > 0
                    ? 'This removes files for good'
                    : 'Nothing is removed right now'
                }
                description={describePreview(preview)}
              />
            )
          )}
          <div className="flex justify-end gap-x-2">
            <Button type="default" disabled={isSaving} onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button
              htmlType="submit"
              type={preview && preview.versions > 0 ? 'danger' : 'primary'}
              loading={isSaving}
              disabled={!canSave}
            >
              Save rule
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex gap-x-2">
          <Button type="default" disabled={!canEdit} onClick={startEditing}>
            {saved ? 'Change rule' : 'Add a rule'}
          </Button>
          {(saved || versions.otherRules) && (
            <Button
              type="default"
              disabled={!canEdit}
              loading={isRemoving}
              onClick={() =>
                remove(undefined, {
                  onSuccess: () => toast.success('Clean-up rule removed'),
                })
              }
            >
              Remove rule
            </Button>
          )}
        </div>
      )}
    </SheetSection>
  )
}

const DeletedFiles = ({ bucketId, versions, canEdit }: SectionProps) => {
  const { ref: projectRef } = useParams()
  const bucket = { projectRef, bucketId }
  const { refetchAllOpenedFolders } = useStorageExplorerStateSnapshot()
  const [searchText, setSearchText] = useState('')
  const search = useDebounce(searchText.trim(), 300)

  const { data, error, isPending, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useDeletedFilesQuery(bucket, search)
  const { mutate: restore, isPending: isRestoring, variables } = useRestoreVersionMutation(bucket)
  const files = data?.pages.flatMap((page) => page.files) ?? []
  const paused = versions.status !== 'ENABLED'

  return (
    <SheetSection className="flex flex-col gap-y-3">
      <div className="space-y-1">
        <p className="text-sm text-foreground">Deleted files</p>
        <p className="text-sm text-foreground-light">
          {versions.deletedFiles === 0
            ? 'No file was deleted since this bucket keeps old versions.'
            : 'Files deleted since this bucket keeps old versions. Bring one back with its last content.'}
        </p>
      </div>
      {versions.deletedFiles > 0 && (
        <>
          <Input
            size="small"
            icon={<Search size={14} />}
            aria-label="Search deleted files"
            placeholder="Search deleted files"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
          {paused && (
            <p className="text-sm text-foreground-light">
              Turn on old versions to bring files back.
            </p>
          )}
          {error ? (
            <AlertError error={error} subject="Failed to read the deleted files" />
          ) : isPending ? (
            <GenericSkeletonLoader />
          ) : files.length === 0 ? (
            <p className="text-sm text-foreground-lighter">No deleted file matches your search.</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {files.map((file) => (
                <li key={file.path} className="flex items-center justify-between gap-x-4 px-4 py-3">
                  <div className="min-w-0">
                    <p className="break-all text-sm text-foreground">{file.path}</p>
                    <p className="text-xs text-foreground-lighter">
                      Deleted <TimestampInfo utcTimestamp={file.deletedAt} className="text-xs" />
                      {file.size !== null && ` · ${formatBytes(file.size)}`}
                    </p>
                  </div>
                  {file.versionId ? (
                    <Button
                      type="default"
                      className="shrink-0"
                      disabled={!canEdit || paused || isRestoring}
                      loading={isRestoring && variables?.path === file.path}
                      onClick={() =>
                        restore(
                          { path: file.path, versionId: file.versionId! },
                          {
                            onSuccess: () => {
                              toast.success(`Brought back ${file.path}`)
                              refetchAllOpenedFolders()
                            },
                          }
                        )
                      }
                    >
                      Bring back
                    </Button>
                  ) : (
                    <span className="shrink-0 text-xs text-foreground-lighter">No copy left</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {hasNextPage && (
            <Button
              type="default"
              className="self-start"
              loading={isFetchingNextPage}
              onClick={() => fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </>
      )}
    </SheetSection>
  )
}

interface BucketVersionsSheetProps {
  visible: boolean
  bucket: Bucket
  onClose: () => void
}

/** Old versions of a bucket's files: the switch, the clean-up rule and the deleted files. */
export const BucketVersionsSheet = ({ visible, bucket, onClose }: BucketVersionsSheetProps) => {
  const { ref: projectRef } = useParams()
  const {
    data: versions,
    error,
    refetch,
  } = useBucketVersionsQuery({ projectRef, bucketId: bucket.id }, { enabled: visible })
  const { can: canEdit } = useAsyncCheckPermissions(PermissionAction.STORAGE_WRITE, '*')

  // Files may have changed since the sheet was open last
  useEffect(() => {
    if (visible) refetch()
  }, [visible, refetch])

  const section = versions && { bucketId: bucket.id, versions, canEdit }

  return (
    <Sheet open={visible} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="default" className="flex flex-col gap-0 overflow-y-auto p-0">
        <SheetHeader>
          <SheetTitle>Old versions and clean-up</SheetTitle>
          <SheetDescription className="break-all">Bucket “{bucket.name}”</SheetDescription>
        </SheetHeader>
        {error ? (
          <SheetSection>
            <AlertError error={error} subject="Failed to read the old versions of this bucket" />
          </SheetSection>
        ) : !section ? (
          <SheetSection>
            <GenericSkeletonLoader />
          </SheetSection>
        ) : !section.versions.available ? (
          <SheetSection>
            <Admonition
              type="default"
              title="Not available for this project yet"
              description={section.versions.reason}
            />
          </SheetSection>
        ) : (
          <div className="divide-y">
            <KeepVersions {...section} />
            {section.versions.status !== 'DISABLED' && (
              <>
                <CleanUp {...section} />
                <DeletedFiles {...section} />
              </>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

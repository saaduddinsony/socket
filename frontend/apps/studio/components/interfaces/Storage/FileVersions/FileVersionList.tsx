import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useQueryClient } from '@tanstack/react-query'
import { Download, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { ButtonTooltip } from '@/components/ui/ButtonTooltip'
import {
  useBucketVersionsQuery,
  useFileVersionsQuery,
  useRemoveVersionMutation,
  useRestoreVersionMutation,
  versionDownloadUrl,
} from '@/data/storage/bucket-versions-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import type { FileVersion } from '@/lib/api/self-hosted/storage-versions'
import { formatBytes } from '@/lib/helpers'
import { useStorageExplorerStateSnapshot } from '@/state/storage-explorer'

/** The copies of one file, in the preview of the file browser. Nothing for a bucket without versions. */
export const FileVersionList = ({ path }: { path: string }) => {
  const { projectRef, selectedBucket, refetchAllOpenedFolders, setSelectedFilePreview } =
    useStorageExplorerStateSnapshot()
  const bucket = { projectRef, bucketId: selectedBucket.id }
  const queryClient = useQueryClient()
  const [toRemove, setToRemove] = useState<FileVersion>()

  const { can: canEdit } = useAsyncCheckPermissions(PermissionAction.STORAGE_WRITE, '*')
  const { data: settings } = useBucketVersionsQuery(bucket)
  const keepsVersions = !!settings?.available && settings.status !== 'DISABLED'
  const { data, error } = useFileVersionsQuery(bucket, path, {
    enabled: keepsVersions,
  })
  const { mutate: restore, isPending: isRestoring, variables } = useRestoreVersionMutation(bucket)
  const { mutate: remove, isPending: isRemoving } = useRemoveVersionMutation(bucket)

  if (!keepsVersions) return null
  if (error) return <p className="text-sm text-destructive">{error.message}</p>
  if (!data) return null

  const old = data.versions.filter((version) => !version.current)
  const paused = settings.status !== 'ENABLED'

  return (
    <div className="space-y-2">
      <p className="text-xs text-foreground-lighter">Old versions</p>
      {old.length === 0 ? (
        <p className="text-sm text-foreground-light">
          This file has not been replaced since the bucket keeps old versions.
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {old.map((version) => (
            <li
              key={version.versionId}
              className="flex items-center justify-between gap-x-2 px-3 py-2"
            >
              <div className="min-w-0">
                <TimestampInfo utcTimestamp={version.createdAt} className="text-sm" />
                <p className="text-xs text-foreground-lighter">
                  {version.deletion
                    ? 'The file was deleted here'
                    : version.size !== null && formatBytes(version.size)}
                </p>
              </div>
              {!version.deletion && (
                <div className="flex shrink-0 items-center gap-x-1">
                  <ButtonTooltip
                    type="default"
                    disabled={!canEdit || paused || isRestoring}
                    loading={isRestoring && variables?.versionId === version.versionId}
                    onClick={() =>
                      restore(
                        { path, versionId: version.versionId },
                        {
                          onSuccess: async () => {
                            toast.success('This version is the current one again')
                            // The preview shows the file under the same address as before
                            queryClient.removeQueries({
                              queryKey: [projectRef, 'buckets'],
                            })
                            setSelectedFilePreview(undefined)
                            await refetchAllOpenedFolders()
                          },
                        }
                      )
                    }
                    tooltip={{
                      content: {
                        side: 'bottom',
                        text: paused
                          ? 'Old versions are paused for this bucket. Turn them on to bring one back.'
                          : undefined,
                      },
                    }}
                  >
                    Bring back
                  </ButtonTooltip>
                  <ButtonTooltip
                    asChild
                    type="text"
                    className="px-1"
                    icon={<Download />}
                    aria-label="Download this version"
                    tooltip={{
                      content: {
                        side: 'bottom',
                        text: 'Download this version',
                      },
                    }}
                  >
                    <a
                      href={versionDownloadUrl(bucket, {
                        path,
                        versionId: version.versionId,
                      })}
                      download
                    />
                  </ButtonTooltip>
                  <ButtonTooltip
                    type="text"
                    className="px-1"
                    icon={<Trash2 />}
                    aria-label="Remove this version for good"
                    disabled={!canEdit}
                    onClick={() => setToRemove(version)}
                    tooltip={{
                      content: {
                        side: 'bottom',
                        text: 'Remove this version for good',
                      },
                    }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.more && (
        <p className="text-xs text-foreground-lighter">
          Only the newest {data.versions.length} are listed here.
        </p>
      )}
      <ConfirmationModal
        visible={toRemove !== undefined}
        size="medium"
        variant="destructive"
        title="Remove this old version"
        confirmLabel="Remove version"
        loading={isRemoving}
        onCancel={() => setToRemove(undefined)}
        onConfirm={() =>
          toRemove &&
          remove(
            { path, versionId: toRemove.versionId },
            {
              onSuccess: () => {
                setToRemove(undefined)
                toast.success('Old version removed')
              },
            }
          )
        }
        alert={{
          base: { variant: 'destructive' },
          title: 'This action cannot be undone',
          description:
            'The copy is deleted from the server. The current file and its other versions stay.',
        }}
      />
    </div>
  )
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from 'ui'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import {
  type BucketHistory,
  type FileVersion,
  historyKeys,
  historyRequest,
  whenText,
} from './FileHistory.utils'
import { ButtonTooltip } from '@/components/ui/ButtonTooltip'
import { formatBytes } from '@/lib/helpers'

type Props = {
  projectRef: string
  bucketId: string
  /** The path of the file inside the bucket */
  path: string
  canWrite: boolean
  /** The current content of the file changed: the file list has to be read again */
  onFilesChanged: () => void
}

/** The versions of one file, in the file details pane. Shows nothing for a bucket that keeps none. */
export const FileVersions = ({ projectRef, bucketId, path, canWrite, onFilesChanged }: Props) => {
  const queryClient = useQueryClient()
  const [confirm, setConfirm] = useState<{ action: 'restore' | 'delete'; version: FileVersion } | null>(
    null
  )

  const { data: history } = useQuery({
    queryKey: historyKeys.bucket(projectRef, bucketId),
    queryFn: () => historyRequest<BucketHistory>(projectRef, bucketId, 'versioning'),
  })
  const keeps = history?.available === true && history.status !== 'DISABLED'

  const { data, error } = useQuery({
    queryKey: historyKeys.versions(projectRef, bucketId, path),
    queryFn: () =>
      historyRequest<{ versions: FileVersion[] }>(projectRef, bucketId, 'versions', {
        query: { path },
      }),
    enabled: keeps,
  })

  const { mutate: change, isPending } = useMutation({
    mutationFn: ({ action, version }: { action: 'restore' | 'delete'; version: FileVersion }) =>
      historyRequest(projectRef, bucketId, 'versions', {
        method: action === 'restore' ? 'POST' : 'DELETE',
        body: { path, versionId: version.versionId },
      }),
    onSuccess: (_data, { action }) => {
      toast.success(action === 'restore' ? 'That version is the current one again' : 'Version deleted')
      setConfirm(null)
      queryClient.invalidateQueries({ queryKey: historyKeys.bucket(projectRef, bucketId) })
      if (action === 'restore') onFilesChanged()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const { mutate: download, variables: downloading } = useMutation({
    mutationFn: async (version: FileVersion) => {
      const { url } = await historyRequest<{ url: string }>(projectRef, bucketId, 'versions', {
        query: { path, versionId: version.versionId },
      })
      window.open(url, '_blank', 'noopener')
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (!keeps) return null

  const old = (data?.versions ?? []).filter((version) => !version.isCurrent)

  return (
    <div className="space-y-2 border-t border-overlay pt-4">
      <h6 className="text-sm text-foreground">Old versions</h6>
      {error && <p className="text-sm text-foreground-light">{(error as Error).message}</p>}
      {!error && old.length === 0 && (
        <p className="text-sm text-foreground-light">
          {history?.available && history.status === 'ENABLED'
            ? 'None yet. The next time this file is replaced or deleted, the content it has now is kept here.'
            : 'None. Keeping old versions is paused for this bucket.'}
        </p>
      )}
      {old.length > 0 && (
        <ul className="divide-y rounded-md border">
          {old.map((version) => (
            <li key={version.versionId} className="flex items-center justify-between gap-x-2 px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm text-foreground-light">
                  {version.isDeleteMarker ? (
                    <Badge variant="default">Deleted here</Badge>
                  ) : (
                    <>
                      {formatBytes(version.size ?? 0)}
                      {version.mimeType ? ` · ${version.mimeType}` : ''}
                    </>
                  )}
                </p>
                <p className="text-xs text-foreground-lighter">
                  {version.isDeleteMarker
                    ? `On ${whenText(version.createdAt)}`
                    : `Current from ${whenText(version.createdAt)} until ${whenText(version.archivedAt)}`}
                </p>
              </div>
              <div className="flex shrink-0 items-center">
                {!version.isDeleteMarker && (
                  <>
                    <ButtonTooltip
                      type="text"
                      className="px-1"
                      icon={<Download />}
                      loading={downloading?.versionId === version.versionId}
                      onClick={() => download(version)}
                      aria-label="Download this version"
                      tooltip={{ content: { side: 'bottom', text: 'Download this version' } }}
                    />
                    <ButtonTooltip
                      type="text"
                      className="px-1"
                      icon={<RotateCcw />}
                      disabled={!canWrite}
                      onClick={() => setConfirm({ action: 'restore', version })}
                      aria-label="Restore this version"
                      tooltip={{ content: { side: 'bottom', text: 'Make this the current version' } }}
                    />
                  </>
                )}
                <ButtonTooltip
                  type="text"
                  className="px-1"
                  icon={<Trash2 />}
                  disabled={!canWrite}
                  onClick={() => setConfirm({ action: 'delete', version })}
                  aria-label="Delete this version for good"
                  tooltip={{ content: { side: 'bottom', text: 'Delete this version for good' } }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}

      <ConfirmationModal
        visible={confirm !== null}
        loading={isPending}
        variant={confirm?.action === 'delete' ? 'destructive' : 'default'}
        title={confirm?.action === 'delete' ? 'Delete this version for good?' : 'Restore this version?'}
        confirmLabel={confirm?.action === 'delete' ? 'Delete version' : 'Restore version'}
        onCancel={() => setConfirm(null)}
        onConfirm={() => confirm && change(confirm)}
      >
        <p className="text-sm text-foreground-light">
          {confirm?.action === 'delete'
            ? 'Only this one old version is removed. It cannot be brought back. The current file and the other versions stay.'
            : 'Its content becomes the current file again. What the file holds now is kept as an old version, so you can switch back. Nothing is deleted.'}
        </p>
      </ConfirmationModal>
    </div>
  )
}

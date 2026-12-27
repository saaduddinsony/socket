import { useParams } from 'common'
import { toast } from 'sonner'

import { TextConfirmModal } from '@/components/ui/TextConfirmModalWrapper'
import { useAnalyticsBucketDeleteMutation } from '@/data/storage/analytics-bucket-delete-mutation'

export interface DeleteAnalyticsBucketModalProps {
  visible: boolean
  bucketId?: string
  onClose: () => void
  onSuccess?: () => void
}

export const DeleteAnalyticsBucketModal = ({
  visible,
  bucketId,
  onClose,
  onSuccess,
}: DeleteAnalyticsBucketModalProps) => {
  const { ref: projectRef } = useParams()

  // The server deletes the tables in the bucket first
  const { mutate: deleteAnalyticsBucket, isPending: isDeleting } = useAnalyticsBucketDeleteMutation(
    {
      onSuccess: () => {
        toast.success(`Deleted bucket “${bucketId}”`)
        onClose()
        onSuccess?.()
      },
    }
  )

  const onConfirmDelete = () => {
    if (!projectRef) return console.error('Project ref is required')
    if (!bucketId) return console.error('No bucket is selected')
    deleteAnalyticsBucket({ projectRef, id: bucketId })
  }

  return (
    <TextConfirmModal
      visible={visible}
      size="medium"
      variant="destructive"
      title={`Delete bucket “${bucketId}”`}
      loading={isDeleting}
      confirmPlaceholder="Type bucket name"
      confirmString={bucketId ?? ''}
      confirmLabel="Delete bucket"
      onCancel={onClose}
      onConfirm={onConfirmDelete}
      alert={{
        title: 'You cannot recover this bucket once deleted',
        description: 'Database backups do not include the files of analytics tables',
      }}
    >
      <p className="text-sm">
        Your bucket <span className="font-bold text-foreground">{bucketId}</span> and all of its
        tables will be permanently deleted.
      </p>
    </TextConfirmModal>
  )
}

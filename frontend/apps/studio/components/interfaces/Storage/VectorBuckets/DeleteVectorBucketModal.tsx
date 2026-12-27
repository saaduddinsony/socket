import { toast } from 'sonner'

import { TextConfirmModal } from '@/components/ui/TextConfirmModalWrapper'
import { useVectorBucketDeleteMutation } from '@/data/storage/vector-bucket-delete-mutation'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

export interface DeleteVectorBucketModalProps {
  visible: boolean
  bucketName?: string
  onCancel: () => void
  onSuccess: () => void
}

export const DeleteVectorBucketModal = ({
  visible,
  bucketName,
  onCancel,
  onSuccess,
}: DeleteVectorBucketModalProps) => {
  const { data: project } = useSelectedProjectQuery()

  // The server deletes the tables in the bucket first
  const { mutate: deleteBucket, isPending: isDeleting } = useVectorBucketDeleteMutation({
    onSuccess: () => {
      toast.success(`Deleted bucket “${bucketName}”`)
      onSuccess()
    },
  })

  const onConfirmDelete = () => {
    if (!project?.ref) return console.error('Project ref is required')
    if (!bucketName) return console.error('No bucket is selected')
    deleteBucket({ projectRef: project.ref, bucketName })
  }

  return (
    <TextConfirmModal
      visible={visible}
      size="medium"
      variant="destructive"
      title={`Delete bucket “${bucketName}”`}
      loading={isDeleting}
      confirmPlaceholder="Type bucket name"
      confirmString={bucketName ?? ''}
      confirmLabel="Delete bucket"
      onCancel={onCancel}
      onConfirm={onConfirmDelete}
      alert={{
        title: 'You cannot recover this bucket once deleted',
        description: 'This action cannot be undone',
      }}
    >
      <p className="text-sm">
        Your bucket <span className="font-bold text-foreground">{bucketName}</span> and all of its
        tables will be permanently deleted.
      </p>
    </TextConfirmModal>
  )
}

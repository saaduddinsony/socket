import { useParams } from 'common'
import { parseAsString, useQueryState } from 'nuqs'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { useVectorBucketIndexDeleteMutation } from '@/data/storage/vector-bucket-index-delete-mutation'
import { useVectorBucketsIndexesQuery } from '@/data/storage/vector-buckets-indexes-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

export const DeleteVectorTableModal = () => {
  const { ref: projectRef, bucketId } = useParams()
  const { data: project } = useSelectedProjectQuery()

  const [selectedTableIdToDelete, setSelectedTableIdToDelete] = useQueryState(
    'deleteTable',
    parseAsString.withOptions({ history: 'push', clearOnDefault: true })
  )

  const { data, isSuccess: isSuccessIndexes } = useVectorBucketsIndexesQuery({
    projectRef,
    vectorBucketName: bucketId,
  })
  const allIndexes = data?.indexes ?? []
  const table = allIndexes.find((index) => index.indexName === selectedTableIdToDelete)

  const {
    mutate: deleteIndex,
    isPending: isDeleting,
    isSuccess: isSuccessDelete,
  } = useVectorBucketIndexDeleteMutation({
    onSuccess: (_, vars) => {
      toast.success(`Deleted table “${vars.indexName}”`)
      setSelectedTableIdToDelete(null)
    },
  })

  const onConfirmDelete = () => {
    if (!project?.ref) return console.error('Project ref is required')
    if (!table) return console.error('Vector table is required')

    deleteIndex({
      projectRef: project?.ref,
      bucketName: table.vectorBucketName,
      indexName: table.indexName,
    })
  }

  useEffect(() => {
    if (!!selectedTableIdToDelete && isSuccessIndexes && !table && !isSuccessDelete) {
      toast(`Table ${selectedTableIdToDelete} cannot be found in your bucket`)
      setSelectedTableIdToDelete(null)
    }
  }, [
    isSuccessIndexes,
    selectedTableIdToDelete,
    table,
    setSelectedTableIdToDelete,
    isSuccessDelete,
  ])

  return (
    <ConfirmationModal
      visible={!!table}
      loading={isDeleting}
      variant="destructive"
      title={`Delete table “${table?.indexName}”`}
      confirmLabel="Delete table"
      confirmLabelLoading="Deleting table"
      onConfirm={onConfirmDelete}
      onCancel={() => setSelectedTableIdToDelete(null)}
    >
      <p className="text-sm">
        The table and every vector in it will be deleted. This action cannot be undone.
      </p>
    </ConfirmationModal>
  )
}

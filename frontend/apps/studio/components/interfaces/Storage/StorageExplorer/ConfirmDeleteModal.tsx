import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import { type BucketHistory, historyKeys, historyRequest } from '../FileHistory/FileHistory.utils'
import { STORAGE_ROW_TYPES } from '../Storage.constants'
import { useStorageExplorerStateSnapshot } from '@/state/storage-explorer'

export const ConfirmDeleteModal = () => {
  const [deleting, setDeleting] = useState(false)
  const {
    projectRef,
    selectedBucket,
    selectedItemsToDelete,
    deleteFolder,
    deleteFiles,
    setSelectedItemsToDelete,
  } = useStorageExplorerStateSnapshot()

  const visible = selectedItemsToDelete.length > 0

  // In a bucket that keeps old versions a delete can be taken back
  const bucketId = selectedBucket?.id
  const { data: history } = useQuery({
    queryKey: historyKeys.bucket(projectRef, bucketId),
    queryFn: () => historyRequest<BucketHistory>(projectRef, bucketId!, 'versioning'),
    enabled: visible && !!projectRef && !!bucketId,
  })
  const keepsVersions = history?.available === true && history.status === 'ENABLED'
  const multipleFiles = selectedItemsToDelete.length > 1

  const title = multipleFiles
    ? `Confirm deletion of ${selectedItemsToDelete.length} items`
    : selectedItemsToDelete.length === 1
      ? `Confirm deletion of ${selectedItemsToDelete[0].name}`
      : ``

  const description = multipleFiles
    ? `Are you sure you want to delete the selected ${selectedItemsToDelete.length} items?`
    : selectedItemsToDelete.length === 1
      ? `Are you sure you want to delete the selected ${selectedItemsToDelete[0].type.toLowerCase()}?`
      : ``

  const onDeleteSelectedFiles = async () => {
    try {
      setDeleting(true)
      if (
        selectedItemsToDelete.length === 1 &&
        selectedItemsToDelete[0].type === STORAGE_ROW_TYPES.FOLDER
      ) {
        await deleteFolder(selectedItemsToDelete[0])
      } else {
        await deleteFiles({ files: selectedItemsToDelete })
      }
    } catch (err) {
    } finally {
      setDeleting(false)
    }
  }

  useEffect(() => {
    setDeleting(false)
  }, [visible])

  return (
    <ConfirmationModal
      size="medium"
      visible={visible}
      title={<span className="break-words">{title}</span>}
      loading={deleting}
      onCancel={() => setSelectedItemsToDelete([])}
      onConfirm={onDeleteSelectedFiles}
      variant="destructive"
      alert={
        keepsVersions
          ? {
              base: { variant: 'default' },
              title: 'This bucket keeps old versions',
              description: `${description} You can bring deleted files back under File history, until they are removed there or by the clean-up rule.`,
            }
          : {
              base: { variant: 'destructive' },
              title: 'This action cannot be undone',
              description,
            }
      }
    />
  )
}

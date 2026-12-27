import { useParams } from 'common'
import { Plus } from 'lucide-react'
import { useRouter } from 'next/router'
import { parseAsBoolean, useQueryState } from 'nuqs'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { Button, Card, CardContent } from 'ui'
import { EmptyStatePresentational } from 'ui-patterns'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { BucketTypeUnavailable, isBucketTypeUnavailable } from '../../BucketTypeUnavailable'
import { DeleteAnalyticsBucketModal } from '../DeleteAnalyticsBucketModal'
import { useSelectedAnalyticsBucket } from '../useSelectedAnalyticsBucket'
import { ConnectSection } from './ConnectSection'
import { CreateTableSheet } from './CreateTableSheet'
import { NamespaceTables } from './NamespaceTables'
import {
  ScaffoldContainer,
  ScaffoldSection,
  ScaffoldSectionDescription,
  ScaffoldSectionTitle,
} from '@/components/layouts/Scaffold'
import AlertError from '@/components/ui/AlertError'
import { useIcebergNamespacesQuery } from '@/data/storage/iceberg-namespaces-query'

export const AnalyticsBucketDetails = () => {
  const router = useRouter()
  const { ref: projectRef, bucketId } = useParams()

  const [showCreateTable, setShowCreateTable] = useQueryState(
    'newTable',
    parseAsBoolean.withDefault(false).withOptions({ history: 'push', clearOnDefault: true })
  )
  const [showDeleteModal, setShowDeleteModal] = useQueryState(
    'delete',
    parseAsBoolean.withDefault(false).withOptions({ history: 'push', clearOnDefault: true })
  )

  const {
    data: bucket,
    error: bucketError,
    isSuccess: isSuccessBucket,
    isError: isErrorBucket,
  } = useSelectedAnalyticsBucket()

  const {
    data: namespaces = [],
    error: namespacesError,
    isPending: isLoadingNamespaces,
    isError: isErrorNamespaces,
  } = useIcebergNamespacesQuery({ projectRef, warehouse: bucket?.name })

  const isMissing = isSuccessBucket && !bucket
  useEffect(() => {
    if (!isMissing || showDeleteModal) return
    toast.info(`Bucket “${bucketId}” does not exist in this project`)
    router.push(`/project/${projectRef}/storage/analytics`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMissing])

  if (isErrorBucket) {
    return (
      <ScaffoldContainer bottomPadding>
        <ScaffoldSection isFullWidth>
          {isBucketTypeUnavailable(bucketError) ? (
            <BucketTypeUnavailable />
          ) : (
            <AlertError subject="Failed to retrieve this bucket" error={bucketError} />
          )}
        </ScaffoldSection>
      </ScaffoldContainer>
    )
  }

  return (
    <>
      <ScaffoldContainer bottomPadding>
        <ScaffoldSection isFullWidth className="flex flex-col gap-y-4">
          <header className="flex flex-col gap-y-4 md:flex-row md:items-end md:justify-between gap-x-8">
            <div>
              <ScaffoldSectionTitle>Tables</ScaffoldSectionTitle>
              <ScaffoldSectionDescription>
                Table files live in the server’s file storage. Database backups do not include them.
              </ScaffoldSectionDescription>
            </div>
            {namespaces.length > 0 && (
              <Button
                type="primary"
                className="w-fit"
                icon={<Plus size={14} />}
                onClick={() => setShowCreateTable(true)}
              >
                New table
              </Button>
            )}
          </header>

          {isErrorNamespaces ? (
            <AlertError subject="Failed to retrieve the tables" error={namespacesError} />
          ) : isLoadingNamespaces ? (
            <GenericSkeletonLoader />
          ) : namespaces.length === 0 ? (
            <EmptyStatePresentational
              title="Create a table"
              description="Create it here, or let the tool that writes your data create it."
            >
              <Button
                type="primary"
                icon={<Plus size={14} />}
                onClick={() => setShowCreateTable(true)}
              >
                New table
              </Button>
            </EmptyStatePresentational>
          ) : (
            namespaces.map((namespace) => (
              <NamespaceTables key={namespace} bucket={bucket!.name} namespace={namespace} />
            ))
          )}
        </ScaffoldSection>

        <ConnectSection bucket={bucketId ?? ''} />

        <ScaffoldSection isFullWidth className="flex flex-col gap-y-4">
          <header>
            <ScaffoldSectionTitle>Manage</ScaffoldSectionTitle>
          </header>
          <Card>
            <CardContent className="flex flex-col md:flex-row md:justify-between gap-y-4 gap-x-8 md:items-center">
              <div className="flex flex-col">
                <h3>Delete bucket</h3>
                <p className="text-sm text-foreground-lighter">
                  This also deletes every table in the bucket.
                </p>
              </div>
              <Button
                type="danger"
                className="w-fit"
                disabled={!bucket}
                onClick={() => setShowDeleteModal(true)}
              >
                Delete bucket
              </Button>
            </CardContent>
          </Card>
        </ScaffoldSection>
      </ScaffoldContainer>

      <CreateTableSheet open={showCreateTable} onOpenChange={setShowCreateTable} />

      <DeleteAnalyticsBucketModal
        visible={showDeleteModal}
        bucketId={bucketId}
        onClose={() => setShowDeleteModal(false)}
        onSuccess={() => router.push(`/project/${projectRef}/storage/analytics`)}
      />
    </>
  )
}

import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useParams } from 'common'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Card, CardContent } from 'ui'
import { Admonition } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import AlertError from '@/components/ui/AlertError'
import { useChangeLinkKeyMutation, useLinkKeyQuery } from '@/data/config/storage-location-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'

/** The key that signs links to files in private buckets. */
export const LinkSigningKey = () => {
  const { ref: projectRef } = useParams()
  const [asking, setAsking] = useState(false)
  const { can: canEdit } = useAsyncCheckPermissions(PermissionAction.STORAGE_ADMIN_WRITE, '*')
  const { data, error, isPending } = useLinkKeyQuery(projectRef)
  const { mutate: change, isPending: isChanging } = useChangeLinkKeyMutation(projectRef)

  return (
    <PageContainer>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Key for signed links</PageSectionTitle>
            <PageSectionDescription>
              Signs the temporary links to files in private buckets. Change it when such a link got
              into the wrong hands.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          {error ? (
            <AlertError error={error} subject="Failed to read the key for signed links" />
          ) : isPending ? (
            <GenericSkeletonLoader />
          ) : !data.available ? (
            <Admonition type="default" title="Not available here yet" description={data.reason} />
          ) : (
            <Card>
              <CardContent className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
                <div className="space-y-1">
                  <p className="text-sm text-foreground">
                    {data.createdAt ? (
                      <>
                        Links have their own key since{' '}
                        <TimestampInfo utcTimestamp={data.createdAt} className="text-sm" />
                      </>
                    ) : (
                      'Links are signed with the JWT secret of the project'
                    )}
                  </p>
                  <p className="text-sm text-foreground-light">
                    {data.createdAt
                      ? 'Links from before then were signed with the JWT secret and work until they expire.'
                      : 'With a key of their own, you can stop all links made with it at any time.'}
                  </p>
                </div>
                <Button
                  type="default"
                  className="shrink-0"
                  disabled={!canEdit}
                  onClick={() => setAsking(true)}
                >
                  {data.createdAt ? 'Change key' : 'Give links their own key'}
                </Button>
              </CardContent>
            </Card>
          )}
          <ConfirmationModal
            visible={asking}
            size="medium"
            variant={data?.createdAt ? 'destructive' : 'default'}
            title={data?.createdAt ? 'Change the key for signed links' : 'Give links their own key'}
            confirmLabel={data?.createdAt ? 'Change key' : 'Make key'}
            loading={isChanging}
            onCancel={() => setAsking(false)}
            onConfirm={() =>
              change(undefined, {
                onSuccess: () => {
                  setAsking(false)
                  toast.success('New links are signed with the new key')
                },
              })
            }
          >
            <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
              {data?.createdAt ? (
                <li>Every link made with the key in use stops working at once.</li>
              ) : (
                <li>
                  Links that exist now go on working until they expire. This change cannot stop
                  them.
                </li>
              )}
              <li>Your apps need no change. They get new links the same way as before.</li>
              <li>Storage starts again, so uploads and downloads stop for a few seconds.</li>
            </ul>
          </ConfirmationModal>
        </PageSectionContent>
      </PageSection>
    </PageContainer>
  )
}

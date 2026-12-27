import { useParams } from 'common'
import { Loader2, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button, Input } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import AlertError from '@/components/ui/AlertError'
import { useSelfHostedCloudflare } from '@/data/cloudflare/self-hosted-cloudflare'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: clear a project's Cloudflare cache. The API token stays on the server. */
export const CloudflareCachePanel = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { query, connect, purge, remove } = useSelfHostedCloudflare(ref)
  const { data: info, error, isPending } = query

  const [zone, setZone] = useState('')
  const [token, setToken] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)

  const isStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'
  // Only a project with an API of its own has a cache in front to clear
  if (project === undefined || (ref !== 'default' && !isStack)) return null

  const onConnect = (event: FormEvent) => {
    event.preventDefault()
    connect.mutate(
      { zone: zone.trim(), token: token.trim() },
      {
        onSuccess: () => {
          setToken('')
          toast.success('Cloudflare is connected.')
        },
        onError: (e: Error) => toast.error(e.message),
      }
    )
  }

  const onPurge = () =>
    purge.mutate(undefined, {
      onSuccess: () => toast.success('Cloudflare is clearing this project\u2019s cache.'),
      onError: (e: Error) => toast.error(e.message),
    })

  return (
    <PageSection id="cloudflare-cache">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Cloudflare cache</PageSectionTitle>
          <PageSectionDescription>
            Clear the Cloudflare cache in front of this project after a change. The API token is
            kept on the server and is never shown again.
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        {error ? (
          <AlertError error={error} subject="Failed to load the Cloudflare settings" />
        ) : isPending ? (
          <GenericSkeletonLoader />
        ) : info.configured ? (
          <div className="flex flex-col gap-4 rounded-md border border-default bg-surface-100 p-5">
            <div className="text-sm text-foreground-light">
              Connected to zone <span className="font-mono text-foreground">{info.zone}</span>
              {info.purgedAt ? (
                <>. Last cleared {new Date(info.purgedAt).toLocaleString()}.</>
              ) : (
                <>.</>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="primary"
                loading={purge.isPending}
                disabled={purge.isPending}
                onClick={onPurge}
              >
                Clear cache
              </Button>
              <Button
                type="default"
                icon={<Trash2 />}
                disabled={purge.isPending || remove.isPending}
                onClick={() => setConfirmRemove(true)}
              >
                Disconnect
              </Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={onConnect}
            className="flex flex-col gap-4 rounded-md border border-default bg-surface-100 p-5"
          >
            <Input
              label="Zone ID"
              descriptionText="The 32-character id from the zone's overview in Cloudflare."
              value={zone}
              onChange={(e) => setZone(e.target.value)}
              placeholder="0123456789abcdef0123456789abcdef"
            />
            <Input
              label="API token"
              type="password"
              descriptionText="A token with the Cache Purge permission on that zone."
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Cloudflare API token"
            />
            <div>
              <Button
                htmlType="submit"
                loading={connect.isPending}
                disabled={connect.isPending || zone.trim() === '' || token.trim() === ''}
                icon={connect.isPending ? <Loader2 className="animate-spin" /> : undefined}
              >
                Connect
              </Button>
            </div>
          </form>
        )}
      </PageSectionContent>

      <ConfirmationModal
        visible={confirmRemove}
        title="Disconnect Cloudflare"
        confirmLabel="Disconnect"
        variant="destructive"
        onCancel={() => setConfirmRemove(false)}
        onConfirm={() =>
          remove.mutate(undefined, {
            onSuccess: () => {
              setConfirmRemove(false)
              toast.success('Cloudflare was disconnected.')
            },
            onError: (e: Error) => toast.error(e.message),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          The saved API token is deleted from the server. The cache is not changed.
        </p>
      </ConfirmationModal>
    </PageSection>
  )
}

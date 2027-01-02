import { useParams } from 'common'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button, Input } from 'ui'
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
import { useNetworkBans } from '@/data/banned-ips/self-hosted-network-bans'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: addresses that the gateway turns away from a project's own API. */
export const NetworkBansPanel = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { query, add, remove } = useNetworkBans(ref)
  const { data, error, isPending } = query
  const [ip, setIp] = useState('')
  const [note, setNote] = useState('')

  const isStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'
  // Only a project with an API of its own has one to turn addresses away from
  if (project === undefined || (ref !== 'default' && !isStack) || data === null) return null

  const onAdd = (event: FormEvent) => {
    event.preventDefault()
    add.mutate(
      { ip: ip.trim(), note: note.trim() || undefined },
      {
        onSuccess: (answer) => {
          setIp('')
          setNote('')
          if (answer?.warning) toast.warning(answer.warning)
          else toast.success('The address is banned.')
        },
        onError: (e) => toast.error(e.message),
      }
    )
  }

  return (
    <PageSection id="network-bans">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Network bans</PageSectionTitle>
          <PageSectionDescription>
            Turn an IP address or a range away from this project&apos;s API. The dashboard always
            stays reachable, so you can take a ban back here.
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        {error ? (
          <AlertError error={error} subject="Failed to load the network bans" />
        ) : isPending ? (
          <GenericSkeletonLoader />
        ) : (
          <div className="flex flex-col gap-4 rounded-md border border-default bg-surface-100 p-5">
            <form onSubmit={onAdd} className="flex flex-col gap-4">
              <Input
                label="Address or range"
                value={ip}
                onChange={(e) => setIp(e.target.value)}
                placeholder="203.0.113.5 or 203.0.113.0/24"
              />
              <Input
                label="Note (optional)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Why it is banned"
              />
              <div>
                <Button
                  htmlType="submit"
                  loading={add.isPending}
                  disabled={add.isPending || ip.trim() === ''}
                >
                  Ban address
                </Button>
              </div>
            </form>
            {data.banned.length === 0 ? (
              <p className="text-sm text-foreground-light">No address is banned.</p>
            ) : (
              <ul className="divide-y divide-default border-t border-default">
                {data.banned.map((ban) => (
                  <li key={ban.cidr} className="flex items-center justify-between gap-4 py-3">
                    <div className="min-w-0">
                      <p className="truncate font-mono text-sm text-foreground">{ban.cidr}</p>
                      <p className="break-words text-xs text-foreground-light">
                        {ban.note ? `${ban.note}, ` : ''}
                        {new Date(ban.createdAt).toLocaleString()}
                      </p>
                    </div>
                    <Button
                      type="default"
                      disabled={remove.isPending}
                      onClick={() =>
                        remove.mutate(ban.cidr, {
                          onSuccess: () => toast.success('The ban is lifted.'),
                          onError: (e) => toast.error(e.message),
                        })
                      }
                    >
                      Lift ban
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </PageSectionContent>
    </PageSection>
  )
}

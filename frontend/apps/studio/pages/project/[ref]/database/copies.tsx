import { useParams } from 'common'
import { Check, Copy, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  copyToClipboard,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Progress,
  RadioGroupStacked,
  RadioGroupStackedItem,
} from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { formatBytes, formatDelay } from '@/components/interfaces/Organization/Servers/Servers.utils'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import {
  type CopyList,
  type ReadCopy,
  useCreateCopyMutation,
  useReadCopiesQuery,
  useRemakeCopyMutation,
  useRemoveCopyMutation,
} from '@/data/database/read-copies-query'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { describeCopy } from '@/lib/read-copies'
import type { NextPageWithLayout } from '@/types'

const Address = ({ label, hint, value }: { label: string; hint: string; value: string }) => {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <p className="text-sm text-foreground m-0">{label}</p>
        <p className="text-xs text-foreground-lighter m-0">{hint}</p>
      </div>
      <div className="flex items-center gap-2 rounded-lg border border-default bg-surface-200 pl-3 pr-1 py-1">
        <code className="flex-1 min-w-0 break-all py-1 text-xs text-foreground-light font-mono">
          {value}
        </code>
        <Button
          type="text"
          className="shrink-0"
          aria-label={`Copy the ${label.toLowerCase()}`}
          icon={copied ? <Check /> : <Copy />}
          onClick={() =>
            copyToClipboard(value, () => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }
        />
      </div>
    </div>
  )
}

const CopyCard = ({
  copy,
  limitBytes,
  isRemaking,
  onRemake,
  onRemove,
}: {
  copy: ReadCopy
  limitBytes: number
  isRemaking: boolean
  onRemake: () => void
  onRemove: () => void
}) => {
  const { label, tone } = describeCopy(copy)
  const { copying, heldBytes } = copy
  const canRemake = copy.state === 'lost' || copy.state === 'unreachable'
  return (
    <Card>
      <CardContent className="flex flex-col gap-5 p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base text-foreground m-0">{copy.server.name}</h2>
              <Badge
                variant={tone === 'good' ? 'success' : tone === 'bad' ? 'destructive' : 'warning'}
              >
                {label}
              </Badge>
            </div>
            <p className="text-sm text-foreground-light m-0 mt-1">
              {copy.server.location || 'No location set'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {canRemake && (
              <Button
                type="default"
                icon={isRemaking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                disabled={isRemaking || copy.server.state !== 'connected'}
                onClick={onRemake}
              >
                Copy again
              </Button>
            )}
            <Button
              type="text"
              icon={<Trash2 />}
              aria-label={`Remove the read copy on ${copy.server.name}`}
              onClick={onRemove}
            />
          </div>
        </div>

        {copy.state === 'copying' && (
          <div className="flex flex-col gap-1.5" aria-live="polite">
            {copying?.totalBytes ? (
              <>
                <Progress
                  value={Math.min(100, (copying.doneBytes / copying.totalBytes) * 100)}
                  aria-label="Copied so far"
                />
                <p className="text-xs text-foreground-lighter m-0 tabular-nums">
                  {formatBytes(copying.doneBytes)} of about {formatBytes(copying.totalBytes)}. The
                  project keeps running, and changes made now are added afterwards.
                </p>
              </>
            ) : (
              <p className="text-xs text-foreground-lighter m-0">
                Getting ready. The first copy on a server also downloads PostgreSQL there.
              </p>
            )}
          </div>
        )}

        {copy.state === 'lost' && (
          <p className="text-sm text-foreground-light m-0">
            {copy.problem} It answers nothing until it has been copied again, so nobody reads old
            data. Socket does that by itself within 6 hours, or press Copy again.
          </p>
        )}
        {copy.state !== 'lost' && copy.problem && (
          <p className="text-sm text-foreground-light m-0 break-words">{copy.problem}</p>
        )}

        {(copy.state === 'following' || copy.state === 'unreachable') && heldBytes !== null && (
          <div className="flex flex-col gap-1.5">
            <Progress
              value={Math.min(100, (heldBytes / limitBytes) * 100)}
              aria-label="Changes kept for this copy"
            />
            <p className="text-xs text-foreground-lighter m-0 tabular-nums">
              The database keeps {formatBytes(heldBytes)} of changes for this copy, and{' '}
              {formatBytes(limitBytes)} at most.
            </p>
          </div>
        )}

        {copy.state !== 'lost' && (
          <div className="flex flex-col gap-4 border-t border-default pt-5">
            <Address
              label="API address"
              hint="With the same keys as the project. Reads only."
              value={copy.apiUrl}
            />
            <Address
              label="Database address"
              hint={`For containers on ${copy.server.id === 'main' ? 'this server' : copy.server.name}, with the project's database password.`}
              value={`postgresql://postgres:[YOUR-PASSWORD]@${copy.database.host}:${copy.database.port}/${copy.database.name}`}
            />
          </div>
        )}
      </CardContent>
    </Card>
  )
}

const AddCopy = ({
  list,
  open,
  serversHref,
  isAdding,
  onClose,
  onAdd,
}: {
  list: CopyList
  open: boolean
  serversHref: string
  isAdding: boolean
  onClose: () => void
  onAdd: (server: string) => void
}) => {
  const [choice, setChoice] = useState<string | null>(null)
  const free = list.servers.filter((server) => !server.reason)
  const chosen = free.find((server) => server.id === choice)?.id ?? free[0]?.id ?? ''
  return (
    <Dialog open={open} onOpenChange={(value) => !value && onClose()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>Add a read copy</DialogTitle>
          <DialogDescription>
            {list.databaseBytes === null
              ? 'Choose the server it goes to.'
              : `Choose the server it goes to. The database is ${formatBytes(list.databaseBytes)}.`}
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-4">
          <RadioGroupStacked value={chosen} onValueChange={setChoice}>
            {list.servers.map((server) => (
              <RadioGroupStackedItem
                key={server.id}
                id={`copy-server-${server.id}`}
                value={server.id}
                disabled={!!server.reason}
                label={server.name}
              >
                <p className="m-0 text-left text-xs text-foreground-lighter">
                  {server.reason ??
                    [server.location, server.delayMs !== null && `${formatDelay(server.delayMs)} away`]
                      .filter(Boolean)
                      .join(', ')}
                </p>
              </RadioGroupStackedItem>
            ))}
          </RadioGroupStacked>
          <p className="text-sm text-foreground-light m-0">
            A copy takes reports and other heavy reading off the database, and stays readable while
            the database itself restarts. On another server it also uses that server&apos;s memory and
            processor instead of this one&apos;s. To add a server, open{' '}
            <Link href={serversHref} className="text-foreground underline">
              Servers
            </Link>
            .
          </p>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="primary"
            loading={isAdding}
            disabled={!chosen || isAdding}
            onClick={() => onAdd(chosen)}
          >
            Start copying
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const ReadCopiesPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data: organization } = useSelectedOrganizationQuery()
  const { data: list, error, isPending } = useReadCopiesQuery(ref)
  const { mutate: create, isPending: isAdding } = useCreateCopyMutation(ref)
  const { mutate: remake, isPending: isRemaking, variables: remaking } = useRemakeCopyMutation(ref)
  const { mutate: remove, isPending: isRemoving } = useRemoveCopyMutation(ref)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<ReadCopy | null>(null)

  const onError = (cause: Error) => toast.error(cause.message)
  const isFull = !!list && list.copies.length >= list.maxCopies

  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth className="flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="heading-title m-0">Read copies</h1>
            <p className="text-sm text-foreground-light mt-1 m-0">
              A second database that follows this one and can only be read. Send reports, exports and
              busy pages to it, and write to the project itself. A copy is a little behind, so read
              what you have just written from the project.
            </p>
          </div>
          {list?.available && (
            <Button
              type="primary"
              icon={<Plus />}
              disabled={isFull}
              title={isFull ? `A project can have ${list.maxCopies} read copies` : undefined}
              onClick={() => setAdding(true)}
            >
              Add read copy
            </Button>
          )}
        </div>

        {isPending && <GenericSkeletonLoader />}
        {error && !list && (
          <Admonition
            type="warning"
            title="Could not load the read copies"
            description={error.message}
          />
        )}
        {list && !list.available && (
          <Admonition
            type="warning"
            title="This project cannot have read copies right now"
            description={list.unavailableReason ?? undefined}
          />
        )}

        {list?.available && (
          <>
            {list.copies.length === 0 && (
              <Card>
                <CardContent className="p-6 text-sm text-foreground-light">
                  This project has no read copies yet. A copy uses about 100 MB of memory and as much
                  disk as the database itself.
                </CardContent>
              </Card>
            )}
            {list.copies.map((copy) => (
              <CopyCard
                key={copy.id}
                copy={copy}
                limitBytes={list.limitBytes}
                isRemaking={isRemaking && remaking?.id === copy.id}
                onRemake={() =>
                  remake(
                    { id: copy.id },
                    { onError, onSuccess: () => toast.success('The database is being copied again') }
                  )
                }
                onRemove={() => setRemoving(copy)}
              />
            ))}
            <Admonition
              type="default"
              title="What a read copy does and does not do"
              description={
                <ul className="m-0 list-disc space-y-1 pl-4">
                  <li>
                    It answers the Data API (/rest/v1) with the same rules and keys. Sign-in, files,
                    Realtime, GraphQL and functions that write stay with the project. Secrets in
                    Vault cannot be read from a copy.
                  </li>
                  <li>
                    When a copy cannot keep up, the database keeps the changes it still needs, up to{' '}
                    {formatBytes(list.limitBytes)}. Past that the copy is given up and the space is
                    free again, so a copy never fills the disk of this project. It is then made anew.
                  </li>
                  <li>
                    A copy is not a backup: what is deleted here is gone there a moment later.
                  </li>
                </ul>
              }
            />
            <AddCopy
              list={list}
              open={adding}
              serversHref={`/org/${organization?.slug ?? 'default'}/servers`}
              isAdding={isAdding}
              onClose={() => setAdding(false)}
              onAdd={(server) =>
                create(
                  { server },
                  {
                    onError,
                    onSuccess: () => {
                      setAdding(false)
                      toast.success('The database is being copied')
                    },
                  }
                )
              }
            />
          </>
        )}

        <ConfirmationModal
          visible={!!removing}
          variant="destructive"
          title={`Remove the read copy on ${removing?.server.name ?? 'this server'}?`}
          confirmLabel="Remove read copy"
          loading={isRemoving}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            if (!removing) return
            remove(
              { id: removing.id },
              {
                onError,
                onSuccess: () => {
                  setRemoving(null)
                  toast.success('The read copy was removed')
                },
              }
            )
          }}
        >
          <p className="text-sm text-foreground-light">
            Its address stops working at once, and its data is deleted. The project and its own data
            are not touched.
          </p>
        </ConfirmationModal>
      </ScaffoldSection>
    </ScaffoldContainer>
  )
}

ReadCopiesPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Read copies">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default ReadCopiesPage

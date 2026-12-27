import { Check, Copy, Loader2, MapPin, Plus, RefreshCw, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useParams } from 'common'
import { useEffect, useState } from 'react'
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
  Input_Shadcn_,
  Progress,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  coordinatesFor,
  describeMachine,
  describeState,
  describeVersion,
  formatBytes,
  formatDelay,
  KNOWN_PLACES,
  usedPercent,
} from './Servers.utils'
import {
  type ClusterServer,
  type JoinInstructions,
  useAddServerMutation,
  useReconnectServerMutation,
  useRemoveServerMutation,
  useServersQuery,
} from '@/data/servers/servers-query'

const Meter = ({ label, percent, detail }: { label: string; percent: number | null; detail: string }) => (
  <div className="flex min-w-0 flex-col gap-1.5">
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-xs text-foreground-light">{label}</span>
      <span className="text-xs tabular-nums text-foreground">
        {percent === null ? 'Not measured' : `${percent}%`}
      </span>
    </div>
    <Progress value={percent ?? 0} aria-label={`${label} in use`} />
    <span className="truncate text-xs text-foreground-lighter">{detail}</span>
  </div>
)

const ServerCard = ({
  server,
  mainVersion,
  updatesHref,
  onReconnect,
  onRemove,
}: {
  server: ClusterServer
  mainVersion: string | null
  updatesHref: string
  onReconnect: (server: ClusterServer) => void
  onRemove: (server: ClusterServer) => void
}) => {
  const state = describeState(server)
  const health = server.health
  const delay = formatDelay(server.delayMs)
  const versionNote = describeVersion(server, mainVersion)
  const isMain = server.role === 'main'

  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-base text-foreground">{server.name}</h3>
              {isMain ? (
                <Badge>This server</Badge>
              ) : (
                <Badge
                  variant={
                    state.tone === 'good' ? 'success' : state.tone === 'bad' ? 'destructive' : 'warning'
                  }
                >
                  {state.label}
                </Badge>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground-light">
              <span className="inline-flex items-center gap-1">
                <MapPin size={13} aria-hidden />
                {server.location || 'No location set'}
              </span>
              {delay && <span title="Round trip from the main server, measured over the link">{delay} away</span>}
              {health?.version && (
                <Link href={updatesHref} className="underline decoration-border-strong underline-offset-2">
                  Version {health.version}
                </Link>
              )}
            </p>
          </div>
          {!isMain && (
            <div className="flex items-center gap-2">
              {server.state !== 'connected' && (
                <Button type="default" icon={<RefreshCw />} onClick={() => onReconnect(server)}>
                  {server.state === 'out-of-contact' ? 'Connect again' : 'New command'}
                </Button>
              )}
              <Button
                type="text"
                icon={<Trash2 />}
                aria-label={`Remove ${server.name}`}
                onClick={() => onRemove(server)}
              />
            </div>
          )}
        </div>

        {state.detail && <p className="text-sm text-foreground-light">{state.detail}</p>}
        {versionNote && <p className="text-sm text-foreground-light">{versionNote}</p>}
        {isMain && !server.location && (
          <p className="text-sm text-foreground-light">
            To show where this server is, set its place on the globe on a project&apos;s home page.
          </p>
        )}

        {server.projects && server.projects.length > 0 && (
          <p className="text-sm text-foreground-light">
            {server.projects.length === 1 ? 'Runs the project ' : 'Runs the projects '}
            {server.projects.map((project, index) => (
              <span key={project.ref}>
                {index > 0 && ', '}
                <Link href={`/project/${project.ref}`} className="text-foreground underline">
                  {project.name}
                </Link>
              </span>
            ))}
            {isMain ? ' and the default project.' : '.'}
          </p>
        )}
        {server.copies && server.copies.length > 0 && (
          <p className="text-sm text-foreground-light">
            {server.copies.length === 1 ? 'Holds a read copy of ' : 'Holds read copies of '}
            {server.copies.map((copy, index) => (
              <span key={copy.id}>
                {index > 0 && ', '}
                <Link
                  href={`/project/${copy.ref}/database/copies`}
                  className="text-foreground underline"
                >
                  {copy.name}
                </Link>
              </span>
            ))}
            .
          </p>
        )}

        {health && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Meter
                label="Processor"
                percent={health.cpu.usagePercent === null ? null : Math.round(health.cpu.usagePercent)}
                detail={health.cpu.cores ? `${health.cpu.cores} cores` : ''}
              />
              <Meter
                label="Memory"
                percent={usedPercent(health.memory.total, health.memory.available)}
                detail={`${formatBytes(health.memory.available)} free of ${formatBytes(health.memory.total)}`}
              />
              <Meter
                label="Disk"
                percent={usedPercent(health.disk.total, health.disk.available)}
                detail={`${formatBytes(health.disk.available)} free of ${formatBytes(health.disk.total)}`}
              />
            </div>
            <p className="text-xs text-foreground-lighter">{describeMachine(health)}</p>
          </>
        )}
      </CardContent>
    </Card>
  )
}

/** The command for a new server, and whether that server has arrived yet. */
const JoinCommand = ({
  instructions,
  server,
}: {
  instructions: JoinInstructions
  server: ClusterServer | undefined
}) => {
  const [copied, setCopied] = useState(false)
  const connected = server?.state === 'connected'

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-foreground-light">
        Run this on the new server. It needs Docker and a way out to the internet, and no port
        has to be opened. The command works once, for 30 minutes, and is not shown again.
      </p>
      <div className="flex flex-col gap-2">
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-strong bg-surface-200 p-3 font-mono text-xs text-foreground">
          {instructions.command}
        </pre>
        <div>
          <Button
            type="default"
            icon={copied ? <Check /> : <Copy />}
            onClick={() => copyToClipboard(instructions.command, () => setCopied(true))}
          >
            {copied ? 'Copied' : 'Copy command'}
          </Button>
        </div>
      </div>
      <div className="flex items-center gap-2 text-sm" aria-live="polite">
        {connected ? (
          <>
            <Check size={14} className="text-brand-600" />
            <span className="text-foreground">{instructions.server.name} is connected.</span>
          </>
        ) : (
          <>
            <Loader2 size={14} className="animate-spin text-foreground-light" />
            <span className="text-foreground-light">
              Waiting for {instructions.server.name}. This changes by itself when it joins.
            </span>
          </>
        )}
      </div>
    </div>
  )
}

export const ServersSettings = () => {
  const { slug } = useParams()
  const { data, error, isPending } = useServersQuery()
  const { mutate: addServer, isPending: isAdding } = useAddServerMutation()
  const { mutate: reconnect } = useReconnectServerMutation()
  const { mutate: removeServer, isPending: isRemoving } = useRemoveServerMutation()

  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [location, setLocation] = useState('')
  const [hub, setHub] = useState<string | null>(null)
  const [instructions, setInstructions] = useState<JoinInstructions | null>(null)
  const [removing, setRemoving] = useState<ClusterServer | null>(null)

  if (isPending) return <GenericSkeletonLoader />
  if (!data) {
    return (
      <Admonition
        type="warning"
        title="The servers could not be read"
        description={error?.message ?? 'Reload the page to try again.'}
      />
    )
  }

  const hubAddress = hub ?? data.hubAddress
  const joined = data.servers.filter((server) => server.role === 'joined')
  const updatesHref = `/org/${slug}/updates`
  const hubLooksLocal = !hubAddress || /\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(hubAddress)

  const closeDialog = () => {
    setAdding(false)
    setInstructions(null)
    setName('')
    setLocation('')
    setHub(null)
  }

  const onAdd = () =>
    addServer(
      {
        name,
        location,
        coordinates: coordinatesFor(location) ?? undefined,
        hub: hubAddress,
      },
      { onSuccess: setInstructions, onError: (cause) => toast.error(cause.message) }
    )

  const onReconnect = (server: ClusterServer) =>
    reconnect(
      { id: server.id, hub: data.hubAddress },
      {
        onSuccess: (result) => {
          setInstructions(result)
          setAdding(true)
        },
        onError: (cause) => toast.error(cause.message),
      }
    )

  return (
    <>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Servers</PageSectionTitle>
          </PageSectionSummary>
          <Button
            type="primary"
            icon={<Plus />}
            disabled={!data.available}
            onClick={() => setAdding(true)}
          >
            Add server
          </Button>
        </PageSectionMeta>
        <PageSectionContent className="flex flex-col gap-4">
          {!data.available && (
            <Admonition
              type="warning"
              title="Servers cannot join right now"
              description={data.unavailableReason ?? undefined}
            />
          )}
          {data.servers.map((server) => (
            <ServerCard
              key={server.id}
              server={server}
              mainVersion={data.version}
              updatesHref={updatesHref}
              onReconnect={onReconnect}
              onRemove={setRemoving}
            />
          ))}
          {data.available && joined.length === 0 && (
            <p className="text-sm text-foreground-light">
              This Socket runs on one server. Add a second one, in any region, and watch both
              from here.
            </p>
          )}
          <Admonition
            type="default"
            title="What a joined server does today"
            description="It runs the projects you place on it (choose the server when you create a project) and holds read copies of projects from any server. Requests for such a project still arrive at this server and travel to it over the encrypted link, so they take the delay shown on its card longer. A project cannot be moved between servers yet, and the default project stays here. Realtime, the AI features and custom email texts cover projects on this server only."
          />
        </PageSectionContent>
      </PageSection>

      <Dialog open={adding} onOpenChange={(open) => (open ? setAdding(true) : closeDialog())}>
        <DialogContent size="medium">
          <DialogHeader>
            <DialogTitle>
              {instructions ? `Join ${instructions.server.name}` : 'Add a server'}
            </DialogTitle>
            <DialogDescription>
              {instructions
                ? 'One command on the new server.'
                : 'Name it, and you get one command to run on it.'}
            </DialogDescription>
          </DialogHeader>
          <DialogSectionSeparator />
          <DialogSection className="flex flex-col gap-4">
            {instructions ? (
              <JoinCommand
                instructions={instructions}
                server={data.servers.find((server) => server.id === instructions.server.id)}
              />
            ) : (
              <>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="text-foreground">Name</span>
                  <Input_Shadcn_
                    autoFocus
                    value={name}
                    maxLength={60}
                    placeholder="Frankfurt 1"
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="text-foreground">Where it is</span>
                  <Input_Shadcn_
                    value={location}
                    maxLength={80}
                    list="socket-known-places"
                    placeholder="Frankfurt, Germany"
                    onChange={(event) => setLocation(event.target.value)}
                  />
                  <datalist id="socket-known-places">
                    {KNOWN_PLACES.map(([place]) => (
                      <option key={place} value={place} />
                    ))}
                  </datalist>
                  <span className="text-xs text-foreground-lighter">
                    {!location
                      ? 'Optional. Socket cannot find out by itself where a server is.'
                      : coordinatesFor(location)
                        ? 'This place gets a pin on the map.'
                        : 'Shown as written, without a pin on the map. Pick a city from the list for a pin.'}
                  </span>
                </label>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="text-foreground">Address of this server</span>
                  <Input_Shadcn_
                    value={hubAddress}
                    placeholder="https://api.your-domain.com"
                    onChange={(event) => setHub(event.target.value)}
                  />
                  <span className="text-xs text-foreground-lighter">
                    {hubLooksLocal
                      ? 'This address only works on this machine. Write the address your apps use to reach Socket, so that the new server can call it.'
                      : 'The new server calls this address. It is the one your apps use.'}
                  </span>
                </label>
              </>
            )}
          </DialogSection>
          <DialogFooter>
            {instructions ? (
              <Button type="default" onClick={closeDialog}>
                Done
              </Button>
            ) : (
              <>
                <Button type="default" onClick={closeDialog}>
                  Cancel
                </Button>
                <Button
                  type="primary"
                  loading={isAdding}
                  disabled={!name.trim() || !hubAddress.trim()}
                  onClick={onAdd}
                >
                  Get the command
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmationModal
        visible={!!removing}
        variant="destructive"
        title={`Remove ${removing?.name ?? 'this server'}?`}
        confirmLabel="Remove server"
        loading={isRemoving}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (!removing) return
          removeServer(
            { id: removing.id },
            {
              onSuccess: () => {
                toast.success(`${removing.name} was removed`)
                setRemoving(null)
              },
              onError: (cause) => toast.error(cause.message),
            }
          )
        }}
      >
        <p className="text-sm text-foreground-light">
          Its link ends now and its key stops working. Nothing is deleted on that server. To stop
          its agent, run <code className="text-code-inline">docker rm -f socket-node</code> there.
        </p>
      </ConfirmationModal>
    </>
  )
}

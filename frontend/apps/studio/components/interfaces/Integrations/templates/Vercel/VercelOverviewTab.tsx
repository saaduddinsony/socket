import { useParams } from 'common'
import { ExternalLink, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox_Shadcn_,
  cn,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { Admonition, GenericSkeletonLoader, TimestampInfo } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import { IntegrationOverviewTab } from '../../Integration/IntegrationOverviewTab'
import {
  useVercelChangeMutation,
  useVercelProjectsQuery,
  useVercelStateQuery,
  useVercelTeamsMutation,
} from '@/data/database-integrations/vercel/vercel-connection'
import type { VercelState } from '@/lib/api/self-hosted/integrations/vercel'

const ENVIRONMENTS = [
  { value: 'production', label: 'Production' },
  { value: 'preview', label: 'Preview' },
  { value: 'development', label: 'Development' },
]

const PREFIXES = [
  { value: 'NEXT_PUBLIC_', label: 'Next.js (NEXT_PUBLIC_)' },
  { value: 'VITE_', label: 'Vite (VITE_)' },
  { value: 'PUBLIC_', label: 'SvelteKit and Astro (PUBLIC_)' },
  { value: 'NUXT_PUBLIC_', label: 'Nuxt (NUXT_PUBLIC_)' },
  { value: 'EXPO_PUBLIC_', label: 'Expo (EXPO_PUBLIC_)' },
  { value: 'none', label: 'None, for a server only' },
]

const PERSONAL = 'personal'

const spinner = <Loader2 className="animate-spin" />

export const VercelOverviewTab = () => {
  const { ref } = useParams()
  const { data, error, isPending } = useVercelStateQuery(ref)

  return (
    <IntegrationOverviewTab
      status={
        <span className="text-sm text-foreground-light">
          {data?.link
            ? `Linked to ${data.link.projectName}`
            : data?.connected
              ? 'Connected'
              : 'Not connected'}
        </span>
      }
      actions={
        <div className="flex flex-col gap-6">
          {isPending && <GenericSkeletonLoader />}
          {error && (
            <Admonition
              type="warning"
              title="Could not load the Vercel connection"
              description={error.message}
            />
          )}
          {data?.problem && (
            <Admonition
              type="warning"
              title="Vercel cannot reach this project"
              description={data.problem}
            />
          )}
          {data && !data.connected && <ConnectCard />}
          {data?.connected && <ConnectedCards state={data} />}
        </div>
      }
    />
  )
}

/** Step one: an access token, and which team it is for. */
const ConnectCard = () => {
  const { ref } = useParams()
  const [token, setToken] = useState('')
  const [team, setTeam] = useState(PERSONAL)
  const {
    data: teams,
    mutate: findTeams,
    isPending: isLooking,
    reset,
  } = useVercelTeamsMutation(ref)
  const { mutate: change, isPending: isConnecting } = useVercelChangeMutation(ref)
  const onError = (error: Error) => {
    toast.error(error.message)
  }

  const connect = (teamId: string | null) =>
    change(
      { action: 'connect', token, teamId },
      { onSuccess: () => toast.success('Connected to Vercel'), onError }
    )

  return (
    <Card>
      <CardContent className="p-6">
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault()
            if (teams) return connect(team === PERSONAL ? null : team)
            findTeams(
              { token },
              {
                onSuccess: (found) => {
                  // Nothing to choose from: do not ask
                  if (found.length === 0) connect(null)
                  else setTeam(found[0].id)
                },
                onError,
              }
            )
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label_Shadcn_ htmlFor="vercel-token">Vercel access token</Label_Shadcn_>
            <Input_Shadcn_
              id="vercel-token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => {
                setToken(event.target.value)
                reset()
              }}
            />
            <p className="text-xs text-foreground-lighter m-0">
              Make one at Vercel and limit it to the team your app is in. It is kept in a file on
              this server, outside the database, and is not part of backups.
            </p>
          </div>

          {teams && teams.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <Label_Shadcn_ htmlFor="vercel-team">Team</Label_Shadcn_>
              <Select_Shadcn_ value={team} onValueChange={setTeam}>
                <SelectTrigger_Shadcn_ id="vercel-team">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  {teams.map(({ id, name, slug }) => (
                    <SelectItem_Shadcn_ key={id} value={id}>
                      {name || slug}
                    </SelectItem_Shadcn_>
                  ))}
                  <SelectItem_Shadcn_ value={PERSONAL}>No team, my own account</SelectItem_Shadcn_>
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-4">
            <Button asChild type="default" icon={<ExternalLink />}>
              <a
                href="https://vercel.com/account/settings/tokens"
                target="_blank"
                rel="noopener noreferrer"
              >
                Get an access token
              </a>
            </Button>
            <Button
              htmlType="submit"
              type="primary"
              disabled={!token.trim() || isLooking || isConnecting}
              icon={isLooking || isConnecting ? spinner : undefined}
            >
              {teams && teams.length > 0 ? 'Connect' : 'Continue'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

const ConnectedCards = ({ state }: { state: VercelState }) => {
  const [isChanging, setIsChanging] = useState(false)
  const { link } = state
  return (
    <>
      {link && !isChanging ? (
        <LinkedCard state={state} link={link} onChange={() => setIsChanging(true)} />
      ) : (
        <SendCard state={state} onDone={() => setIsChanging(false)} canCancel={!!link} />
      )}
      <AccountCard state={state} />
    </>
  )
}

/** Step two: which Vercel project gets the address and the keys. */
const SendCard = ({
  state,
  onDone,
  canCancel,
}: {
  state: VercelState
  onDone: () => void
  canCancel: boolean
}) => {
  const { ref } = useParams()
  const [search, setSearch] = useState('')
  const [projectId, setProjectId] = useState(state.link?.projectId ?? '')
  const [targets, setTargets] = useState<string[]>(
    state.link?.targets ?? ENVIRONMENTS.map(({ value }) => value)
  )
  const [prefix, setPrefix] = useState(
    state.link ? state.link.publicPrefix || 'none' : 'NEXT_PUBLIC_'
  )
  const { data: projects, error, isPending } = useVercelProjectsQuery(ref, search)
  const { send, isSending, question } = useSend(onDone)

  return (
    <Card>
      <CardContent className="flex flex-col gap-6 p-6">
        <div className="flex flex-col gap-1.5">
          <Label_Shadcn_ htmlFor="vercel-search">Vercel project</Label_Shadcn_>
          <Input_Shadcn_
            id="vercel-search"
            placeholder="Search by name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div
            role="radiogroup"
            aria-label="Vercel project"
            className="max-h-60 overflow-y-auto rounded-md border border-default divide-y divide-default"
          >
            {isPending && (
              <p className="p-3 m-0 text-sm text-foreground-lighter">Loading projects</p>
            )}
            {error && <p className="p-3 m-0 text-sm text-foreground-light">{error.message}</p>}
            {projects?.length === 0 && (
              <p className="p-3 m-0 text-sm text-foreground-lighter">
                {search ? 'No project has this name.' : 'There is no project in this team yet.'}
              </p>
            )}
            {projects?.map((project) => (
              <button
                key={project.id}
                type="button"
                role="radio"
                aria-checked={project.id === projectId}
                className={cn(
                  'flex w-full items-center justify-between gap-4 px-3 py-2 text-left text-sm',
                  project.id === projectId
                    ? 'bg-surface-300 text-foreground'
                    : 'text-foreground-light hover:bg-surface-200'
                )}
                onClick={() => setProjectId(project.id)}
              >
                <span className="truncate">{project.name}</span>
                {project.framework && (
                  <span className="shrink-0 text-xs text-foreground-lighter">
                    {project.framework}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-sm text-foreground">Environments</legend>
          {ENVIRONMENTS.map(({ value, label }) => (
            <label
              key={value}
              htmlFor={`vercel-${value}`}
              className="flex w-fit items-center gap-2 text-sm text-foreground-light"
            >
              <Checkbox_Shadcn_
                id={`vercel-${value}`}
                checked={targets.includes(value)}
                onCheckedChange={(checked) =>
                  setTargets(
                    checked ? [...targets, value] : targets.filter((target) => target !== value)
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>

        <div className="flex flex-col gap-1.5">
          <Label_Shadcn_ htmlFor="vercel-prefix">Names for the browser</Label_Shadcn_>
          <Select_Shadcn_ value={prefix} onValueChange={setPrefix}>
            <SelectTrigger_Shadcn_ id="vercel-prefix">
              <SelectValue_Shadcn_ />
            </SelectTrigger_Shadcn_>
            <SelectContent_Shadcn_>
              {PREFIXES.map(({ value, label }) => (
                <SelectItem_Shadcn_ key={value} value={value}>
                  {label}
                </SelectItem_Shadcn_>
              ))}
            </SelectContent_Shadcn_>
          </Select_Shadcn_>
          <p className="text-xs text-foreground-lighter m-0">
            Most frameworks show a variable to the browser only when its name starts this way.
            Secret keys never get such a name.
          </p>
        </div>

        <VariableList variables={state.variables} database={state.database} />

        <div className="flex flex-wrap items-center justify-end gap-2">
          {canCancel && (
            <Button type="default" disabled={isSending} onClick={onDone}>
              Cancel
            </Button>
          )}
          <Button
            type="primary"
            disabled={!projectId || targets.length === 0 || !!state.problem || isSending}
            icon={isSending ? spinner : undefined}
            onClick={() =>
              send({ projectId, targets, publicPrefix: prefix === 'none' ? '' : prefix })
            }
          >
            Send to Vercel
          </Button>
        </div>
        {question}
      </CardContent>
    </Card>
  )
}

const VariableList = ({
  variables,
  database,
}: {
  variables: VercelState['variables']
  database: boolean
}) => (
  <div className="flex flex-col gap-1.5">
    <p className="text-sm text-foreground m-0">What is sent</p>
    <ul className="grid gap-x-6 gap-y-1 rounded-md border border-default bg-surface-200 p-3 sm:grid-cols-2">
      {variables.map(({ key, secret }) => (
        <li key={key} className="flex items-center justify-between gap-2 text-xs">
          <code className="min-w-0 break-all">{key}</code>
          {secret && <Badge>Secret</Badge>}
        </li>
      ))}
    </ul>
    {!database && (
      <p className="text-xs text-foreground-lighter m-0">
        The database addresses (POSTGRES_URL and others) are added once the connection pooler is on
        with outside access. The app does not need them to use the API.
      </p>
    )}
  </div>
)

const LinkedCard = ({
  state,
  link,
  onChange,
}: {
  state: VercelState
  link: NonNullable<VercelState['link']>
  onChange: () => void
}) => {
  const { send, isSending, question } = useSend()
  const environments = ENVIRONMENTS.filter(({ value }) => link.targets.includes(value))
  return (
    <Card>
      <CardContent className="flex flex-col gap-6 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 text-base text-foreground m-0">
              <span className="break-all">{link.projectName}</span>
              <Badge variant={link.upToDate ? 'success' : 'warning'}>
                {link.upToDate ? 'Up to date' : 'Out of date'}
              </Badge>
            </p>
            <p className="text-sm text-foreground-light mt-1 m-0">
              {environments.map(({ label }) => label).join(', ')}, sent{' '}
              <TimestampInfo utcTimestamp={link.sentAt} className="text-sm" />
            </p>
          </div>
          <div className="flex gap-2">
            <Button type="default" onClick={onChange} disabled={isSending}>
              Change
            </Button>
            <Button
              type={link.upToDate ? 'default' : 'primary'}
              disabled={isSending || !!state.problem}
              icon={isSending ? spinner : undefined}
              onClick={() => send({})}
            >
              Send again
            </Button>
          </div>
        </div>
        {!link.upToDate && (
          <Admonition
            type="warning"
            title="This project's address or keys changed since they were sent"
            description="Send them again, then redeploy the app at Vercel."
          />
        )}
        <VariableList variables={state.variables} database={state.database} />
        {question}
      </CardContent>
    </Card>
  )
}

const AccountCard = ({ state }: { state: VercelState }) => {
  const { ref } = useParams()
  const { mutate: change, isPending } = useVercelChangeMutation(ref)
  const [isAsking, setIsAsking] = useState(false)
  const [remove, setRemove] = useState(false)
  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-4 p-6">
        <div>
          <p className="text-sm text-foreground m-0">Vercel account</p>
          <p className="text-sm text-foreground-light mt-1 m-0">
            {[state.account, state.teamName].filter(Boolean).join(', team ')}
          </p>
        </div>
        <Button type="default" onClick={() => setIsAsking(true)}>
          Disconnect
        </Button>
        <ConfirmationModal
          visible={isAsking}
          title="Disconnect Vercel"
          confirmLabel="Disconnect"
          confirmLabelLoading="Disconnecting"
          variant="destructive"
          loading={isPending}
          onCancel={() => setIsAsking(false)}
          onConfirm={() =>
            change(
              { action: 'disconnect', remove },
              {
                onSuccess: () => {
                  setIsAsking(false)
                  toast.success('Disconnected from Vercel')
                },
                onError: (error) => toast.error(error.message),
              }
            )
          }
        >
          <div className="flex flex-col gap-4 text-sm text-foreground-light">
            <p className="m-0">
              Socket forgets the access token. The token itself stays valid until you delete it at
              Vercel.
            </p>
            {state.link && (
              <label htmlFor="vercel-remove" className="flex items-start gap-2">
                <Checkbox_Shadcn_
                  id="vercel-remove"
                  className="mt-0.5"
                  checked={remove}
                  onCheckedChange={(checked) => setRemove(checked === true)}
                />
                <span>
                  Also remove the variables Socket sent to {state.link.projectName}. The app loses
                  its connection at its next deployment.
                </span>
              </label>
            )}
          </div>
        </ConfirmationModal>
      </CardContent>
    </Card>
  )
}

type Sending = { projectId?: string; targets?: string[]; publicPrefix?: string }

/** Sends, and asks first when that would replace a variable somebody else set. */
function useSend(onDone?: () => void) {
  const { ref } = useParams()
  const { mutate: change, isPending: isSending } = useVercelChangeMutation(ref)
  const [conflict, setConflict] = useState<{ names: string[]; sending: Sending } | null>(null)

  const send = (sending: Sending, replace = false) =>
    change(
      { action: 'send', ...sending, replace },
      {
        onSuccess: () => {
          setConflict(null)
          toast.success('Sent. The app uses it from its next deployment at Vercel.')
          onDone?.()
        },
        onError: (error) => {
          const names = error.body?.variables
          if (names?.length) return setConflict({ names, sending })
          setConflict(null)
          toast.error(error.message)
        },
      }
    )

  const question = (
    <ConfirmationModal
      visible={!!conflict}
      title="Replace variables at Vercel?"
      confirmLabel="Replace"
      confirmLabelLoading="Replacing"
      variant="destructive"
      loading={isSending}
      onCancel={() => setConflict(null)}
      onConfirm={() => conflict && send(conflict.sending, true)}
    >
      <p className="text-sm text-foreground-light">
        The Vercel project already has these, set by someone else. Their values are lost when you
        replace them:
      </p>
      <ul className="mt-2 list-disc pl-5 text-sm">
        {conflict?.names.map((name) => (
          <li key={name}>
            <code className="text-code-inline break-all">{name}</code>
          </li>
        ))}
      </ul>
    </ConfirmationModal>
  )
  return { send: (sending: Sending) => send(sending), isSending, question }
}

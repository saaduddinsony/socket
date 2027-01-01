import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import { BASE_PATH } from '@/lib/constants'

dayjs.extend(relativeTime)

/** Who connected an app, worked out server-side from the signed maker line. */
export type AppMaker =
  | { state: 'known'; id: string; email: string | null; sharedLogin: boolean }
  | { state: 'unknown' }
  | { state: 'changed' }

export type ConnectedApp = {
  id: number
  app_name: string
  app_kind: 'known' | 'metadata' | 'registered'
  app_host: string | null
  project_ref: string
  access: 'read' | 'write'
  approved_by: string
  maker: AppMaker
  created_at: string
  last_used_at: string | null
  expires_at: string | null
}

/** One plain line for who connected an app and when, honest about what we can and can't tell. */
export const connectedByLine = (maker: AppMaker | undefined, createdAt: string): string => {
  const when = dayjs(createdAt).fromNow()
  if (!maker || maker.state === 'unknown') return `Connected ${when}. Who connected it was not recorded.`
  if (maker.state === 'changed') return `Connected ${when}. The record of who connected it was changed.`
  if (maker.sharedLogin) return `Connected with the shared login ${when}.`
  return `Connected by ${maker.email ?? 'a team member'} ${when}.`
}

const API = `${BASE_PATH}/api/self-hosted/oauth/connections`
const QUERY_KEY = ['self-hosted', 'connected-apps']

async function readConnectedApps(): Promise<ConnectedApp[]> {
  const response = await fetch(API, { headers: { Accept: 'application/json' } })
  const body = await response.json().catch(() => undefined)
  if (!response.ok) throw new Error(body?.error?.message ?? 'Could not read the connected apps')
  return body
}

async function disconnectApp(id: number): Promise<void> {
  const response = await fetch(`${API}?id=${id}`, { method: 'DELETE' })
  if (!response.ok) {
    const body = await response.json().catch(() => undefined)
    throw new Error(body?.error?.message ?? 'Could not disconnect the app')
  }
}

/**
 * The apps that signed in with Socket and can reach a project right now, with a way to end
 * each connection. Shown on the self-hosted Access Tokens page.
 */
export const ConnectedApps = () => {
  const queryClient = useQueryClient()
  const [leaving, setLeaving] = useState<ConnectedApp>()
  // The address the dashboard was opened at is the address an app must be given
  const [origin, setOrigin] = useState('https://your-socket-server')
  useEffect(() => setOrigin(window.location.origin), [])

  const {
    data: apps,
    isPending,
    isError,
    error,
  } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: readConnectedApps,
  })

  const { mutate: disconnect, isPending: isDisconnecting } = useMutation({
    mutationFn: (app: ConnectedApp) => disconnectApp(app.id),
    onSuccess: async (_, app) => {
      toast.success(`${app.app_name} is disconnected`)
      setLeaving(undefined)
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY })
    },
    onError: (failure: Error) => toast.error(failure.message),
  })

  return (
    <Card className="mt-8" id="connected-apps">
      <CardHeader>
        <CardTitle>Connected apps</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-y-4">
        <p className="text-sm text-foreground-light">
          Apps such as Claude can connect to a project by signing in here, without a token to copy.
          Give the app the project's MCP address, for the first project{' '}
          <code className="text-code-inline break-all">{origin}/mcp</code>, and approve it on the
          page that opens. A connection reads only, unless you allow writing when you approve it,
          and ends after 30 days without use.
        </p>

        {isPending && <p className="text-sm text-foreground-lighter">Loading…</p>}
        {isError && (
          <p role="alert" className="text-sm text-destructive">
            {(error as Error).message}
          </p>
        )}
        {apps && apps.length === 0 && (
          <p className="rounded-2xl border border-dashed border-default p-4 text-sm text-foreground-lighter">
            No app is connected.
          </p>
        )}

        {apps && apps.length > 0 && (
          <ul className="flex flex-col divide-y divide-border rounded-2xl border border-default">
            {apps.map((app) => (
              <li
                key={app.id}
                className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm text-foreground">
                    <span className="break-words">{app.app_name}</span>
                    <Badge variant={app.access === 'write' ? 'warning' : 'default'}>
                      {app.access === 'write' ? 'Read and write' : 'Read only'}
                    </Badge>
                  </p>
                  <p className="mt-1 text-sm text-foreground-light">
                    Project <span className="font-mono text-[13px]">{app.project_ref}</span>
                    {app.app_host ? `, described at ${app.app_host}` : ', registered itself'}
                  </p>
                  <p className="mt-1 text-xs text-foreground-lighter">
                    {connectedByLine(app.maker, app.created_at)}{' '}
                    {app.last_used_at ? `Last used ${dayjs(app.last_used_at).fromNow()}.` : 'Not used yet.'}
                  </p>
                </div>
                <Button
                  type="default"
                  className="shrink-0 self-start rounded-full sm:self-center"
                  onClick={() => setLeaving(app)}
                >
                  Disconnect
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <ConfirmationModal
        visible={!!leaving}
        variant="destructive"
        title={`Disconnect ${leaving?.app_name ?? 'this app'}?`}
        confirmLabel="Disconnect"
        confirmLabelLoading="Disconnecting"
        loading={isDisconnecting}
        onCancel={() => setLeaving(undefined)}
        onConfirm={() => leaving && disconnect(leaving)}
      >
        <p className="text-sm text-foreground-light">
          It loses access to project {leaving?.project_ref} with its next request. To use it again,
          someone has to sign in and approve it again.
        </p>
      </ConfirmationModal>
    </Card>
  )
}

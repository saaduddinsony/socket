import { useParams } from 'common'
import { Check, Copy, Download, Loader2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  copyToClipboard,
  Input_Shadcn_,
  Label_Shadcn_,
  Switch,
  TextArea_Shadcn_,
} from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'

import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import {
  getPoolerUrl,
  useSavePoolerMutation,
  useSelfHostedPoolerQuery,
} from '@/data/database/self-hosted-pooler-query'
import type { PoolerStatus } from '@/lib/api/self-hosted/pooler'
import {
  connectionString,
  formFromStatus,
  parseAllowed,
  type PoolerForm,
  settingsFromForm,
} from '@/lib/pooler-form'
import type { NextPageWithLayout } from '@/types'

const STATE_LABEL: Record<PoolerStatus['state'], string> = {
  off: 'Off',
  running: 'Running',
  starting: 'Starting',
  unhealthy: 'Not answering',
  stopped: 'Stopped',
}

const ConnectionRow = ({ label, hint, value }: { label: string; hint: string; value: string }) => {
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
          aria-label={`Copy the ${label.toLowerCase()} connection string`}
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

const PoolerPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data, error, isPending } = useSelfHostedPoolerQuery(ref)
  const { mutate: save, isPending: isSaving } = useSavePoolerMutation(ref)

  const [form, setForm] = useState<PoolerForm | null>(null)
  // The form follows the server until someone edits it
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (data && !dirty) setForm(formFromStatus(data))
  }, [data, dirty])

  const set = (change: Partial<PoolerForm>) => {
    setDirty(true)
    setForm((current) => (current ? { ...current, ...change } : current))
  }

  const allowed = useMemo(() => parseAllowed(form?.allowedText ?? ''), [form?.allowedText])
  const opensToEveryone = !!form?.outside && allowed.includes('0.0.0.0/0')
  const needsAddress = !!form?.enabled && !!form?.outside && allowed.length === 0

  const onSave = () => {
    if (!form) return
    save(
      { enabled: form.enabled, settings: settingsFromForm(form) },
      {
        onSuccess: (status) => {
          setDirty(false)
          setForm(formFromStatus(status))
          toast.success(
            status.enabled
              ? status.outside
                ? 'The pooler is running and open to the allowed addresses'
                : 'The pooler is running. It is not reachable from outside the server.'
              : 'The pooler is off'
          )
        },
        onError: (error) => toast.error(error.message),
      }
    )
  }

  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth className="flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="heading-title flex items-center gap-3 m-0">
              Connection pooler
              {data?.available && (
                <Badge variant={data.state === 'running' ? 'success' : 'default'}>
                  {STATE_LABEL[data.state]}
                </Badge>
              )}
            </h1>
            <p className="text-sm text-foreground-light mt-1 m-0">
              Lets many short connections share a few database connections, and lets apps and tools
              outside this server reach the database over SSL. It runs PgBouncer and uses about 15
              MB of memory while it is on.
            </p>
          </div>
        </div>

        {isPending && <GenericSkeletonLoader />}
        {error && (
          <Admonition
            type="warning"
            title="Could not load the pooler"
            description={error.message}
          />
        )}
        {data && !data.available && (
          <Admonition
            type="warning"
            title="The pooler is not available on this server"
            description={data.reason ?? ''}
          />
        )}

        {data?.available && form && (
          <>
            <Card>
              <CardContent className="flex flex-col gap-6 p-6">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <Label_Shadcn_ htmlFor="pooler-enabled" className="text-base text-foreground">
                      Pooler
                    </Label_Shadcn_>
                    <p className="text-sm text-foreground-light mt-1 m-0 max-w-xl">
                      Apps on this server connect to it instead of the database. Each person signs
                      in with their own database user and password.
                    </p>
                  </div>
                  <Switch
                    id="pooler-enabled"
                    checked={form.enabled}
                    onCheckedChange={(enabled) => set({ enabled })}
                  />
                </div>

                {form.enabled && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label_Shadcn_ htmlFor="pooler-pool-size">
                        Database connections per user
                      </Label_Shadcn_>
                      <Input_Shadcn_
                        id="pooler-pool-size"
                        inputMode="numeric"
                        value={form.poolSize}
                        onChange={(event) => set({ poolSize: event.target.value })}
                      />
                      <p className="text-xs text-foreground-lighter m-0">
                        Kept open to the database, in each mode. Keep the total below the
                        database&apos;s connection limit.
                      </p>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label_Shadcn_ htmlFor="pooler-max-clients">Client connections</Label_Shadcn_>
                      <Input_Shadcn_
                        id="pooler-max-clients"
                        inputMode="numeric"
                        value={form.maxClients}
                        onChange={(event) => set({ maxClients: event.target.value })}
                      />
                      <p className="text-xs text-foreground-lighter m-0">
                        How many apps may be connected at once, in each mode.
                      </p>
                    </div>
                  </div>
                )}

                {data.inside && !dirty && (
                  <div className="flex flex-col gap-4 border-t border-default pt-6">
                    <p className="text-sm text-foreground-light m-0">
                      From containers on this server. Replace [YOUR-PASSWORD] with the database
                      password.
                    </p>
                    <ConnectionRow
                      label="Transaction mode"
                      hint="Serverless functions and many short connections"
                      value={connectionString(
                        data.inside.host,
                        data.inside.transactionPort,
                        data.database
                      )}
                    />
                    <ConnectionRow
                      label="Session mode"
                      hint="Migrations, pg_dump and tools that keep a session"
                      value={connectionString(
                        data.inside.host,
                        data.inside.sessionPort,
                        data.database
                      )}
                    />
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="flex flex-col gap-6 p-6">
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <Label_Shadcn_ htmlFor="pooler-outside" className="text-base text-foreground">
                      Outside access
                    </Label_Shadcn_>
                    <p className="text-sm text-foreground-light mt-1 m-0 max-w-xl">
                      {form.enabled
                        ? 'Opens two ports on this server for the addresses you list. Connections must use SSL. Off by default, and an update or redeploy never turns it on.'
                        : 'Turn the pooler on first. Outside connections go through it.'}
                    </p>
                  </div>
                  <Switch
                    id="pooler-outside"
                    checked={form.enabled && form.outside}
                    disabled={!form.enabled}
                    onCheckedChange={(outside) => set({ outside })}
                  />
                </div>

                {form.enabled && form.outside && (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <Label_Shadcn_ htmlFor="pooler-allowed">Allowed addresses</Label_Shadcn_>
                      <TextArea_Shadcn_
                        id="pooler-allowed"
                        rows={4}
                        className="font-mono text-xs"
                        placeholder={'203.0.113.7\n198.51.100.0/24'}
                        value={form.allowedText}
                        onChange={(event) => set({ allowedText: event.target.value })}
                      />
                      <p className="text-xs text-foreground-lighter m-0">
                        One IPv4 address or range per line. Everyone else is refused by the pooler
                        itself, so this holds even where Docker goes around the server&apos;s
                        firewall. IPv6 callers are refused.
                      </p>
                    </div>

                    {needsAddress && (
                      <Admonition
                        type="default"
                        title="Add at least one address"
                        description="Outside access with an empty list would let nobody in. To let every address in, add 0.0.0.0/0."
                      />
                    )}
                    {opensToEveryone && (
                      <Admonition
                        type="warning"
                        title="0.0.0.0/0 lets every address on the internet try to sign in"
                        description="Only the database passwords stand in the way. Use it only if your callers have no fixed address, and use long passwords."
                      />
                    )}

                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="flex flex-col gap-1.5">
                        <Label_Shadcn_ htmlFor="pooler-transaction-port">
                          Transaction mode port
                        </Label_Shadcn_>
                        <Input_Shadcn_
                          id="pooler-transaction-port"
                          inputMode="numeric"
                          value={form.transactionPort}
                          onChange={(event) => set({ transactionPort: event.target.value })}
                        />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label_Shadcn_ htmlFor="pooler-session-port">
                          Session mode port
                        </Label_Shadcn_>
                        <Input_Shadcn_
                          id="pooler-session-port"
                          inputMode="numeric"
                          value={form.sessionPort}
                          onChange={(event) => set({ sessionPort: event.target.value })}
                        />
                      </div>
                    </div>
                  </>
                )}

                {data.outside && !dirty && (
                  <div className="flex flex-col gap-4 border-t border-default pt-6">
                    <ConnectionRow
                      label="Transaction mode"
                      hint="Serverless functions and many short connections"
                      value={connectionString(
                        data.outside.host,
                        data.outside.transactionPort,
                        data.database,
                        true
                      )}
                    />
                    <ConnectionRow
                      label="Session mode"
                      hint="Migrations, pg_dump and tools that keep a session"
                      value={connectionString(
                        data.outside.host,
                        data.outside.sessionPort,
                        data.database,
                        true
                      )}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <p className="text-xs text-foreground-lighter m-0 max-w-xl">
                        The certificate is signed by this project&apos;s own authority. To have a
                        client check it, download the authority and use sslmode=verify-full with
                        sslrootcert. If your domain goes through a proxy such as Cloudflare, put the
                        server&apos;s own address in place of the host name.
                      </p>
                      <Button asChild type="default" icon={<Download />}>
                        <a href={`${getPoolerUrl(ref!)}/certificate`} download>
                          Download certificate
                        </a>
                      </Button>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            <div className="flex flex-wrap items-center justify-end gap-4">
              {dirty && (
                <p className="text-xs text-foreground-lighter m-0">
                  Saving restarts the pooler. Open connections reconnect.
                </p>
              )}
              {dirty && (
                <Button
                  type="default"
                  disabled={isSaving}
                  onClick={() => {
                    setDirty(false)
                    setForm(formFromStatus(data))
                  }}
                >
                  Cancel
                </Button>
              )}
              <Button
                type="primary"
                disabled={!dirty || isSaving || needsAddress}
                icon={isSaving ? <Loader2 className="animate-spin" /> : undefined}
                onClick={onSave}
              >
                {isSaving ? 'Saving' : 'Save changes'}
              </Button>
            </div>
          </>
        )}
      </ScaffoldSection>
    </ScaffoldContainer>
  )
}

PoolerPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Connection pooler">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default PoolerPage

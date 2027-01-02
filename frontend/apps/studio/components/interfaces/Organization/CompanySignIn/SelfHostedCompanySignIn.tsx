import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { FormEvent, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns'

import { teamFetch, useRoleIn } from '@/data/self-hosted-team/team'
import { ROLE } from '@/lib/api/self-hosted/team/roles'

/** The role a domain rule may grant. Higher roles are given by invitation on the Team page. */
type DomainRole = 'read_only' | 'developer'
type DomainRule = { domain: string; role: DomainRole; org?: string }

type WaitingAccount = { login: string; account: string; email: string; name: string; at: string }

/** What the owner's page is allowed to see. The client secret never leaves the server. */
type CompanySignInStatus = {
  configured: boolean
  issuer: string | null
  clientId: string | null
  orgClaim: 'hd' | 'tid' | null
  needsOrg: boolean
  domainRules: DomainRule[]
  /** Where the provider sends people back to */
  callbackUrl?: string
  /** Whether the provider may open owners' logins too. Missing where this can't be chosen. */
  ownerLogins?: boolean
  /** Other accounts at the provider that have the address of a login now. Missing where logins are found by address. */
  waiting?: WaitingAccount[]
}

type TestResult = { ok: boolean; issuer: string; endpoints: string[]; keyCount: number }

const cardClass = 'rounded-[24px] border border-default bg-surface-100 p-6'
const roleLabel: Record<DomainRole, string> = { read_only: 'Read-only', developer: 'Developer' }

const signInKey = ['self-hosted', 'company-sign-in'] as const

/**
 * The Company sign-in page of a self-hosted Socket dashboard: the OpenID provider an owner trusts,
 * and the domain rules that give a role to people who sign in through it. The server checks that the
 * caller is an owner again and never hands back the client secret; this page only leaves out what a
 * non-owner cannot do.
 */
export const SelfHostedCompanySignIn = () => {
  const { slug } = useParams()
  const queryClient = useQueryClient()
  const myRole = useRoleIn(slug)
  const isOwner = myRole === ROLE.OWNER

  const { data: status, isPending } = useQuery<CompanySignInStatus>({
    queryKey: signInKey,
    queryFn: () => teamFetch('/self-hosted/company-sign-in'),
    enabled: isOwner,
  })

  const [issuer, setIssuer] = useState('')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [ruleDomain, setRuleDomain] = useState('')
  const [ruleRole, setRuleRole] = useState<DomainRole>('read_only')
  const [ruleOrg, setRuleOrg] = useState('')
  const [test, setTest] = useState<TestResult>()

  const refresh = () => queryClient.invalidateQueries({ queryKey: signInKey })
  const onError = (error: Error) => toast.error(error.message)

  const connect = useMutation({
    mutationFn: () =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action: 'connect', issuer, clientId, clientSecret }),
      }),
    onSuccess: () => {
      setClientSecret('')
      setTest(undefined)
      toast.success('Provider connected.')
      refresh()
    },
    onError,
  })

  const disconnect = useMutation({
    mutationFn: () =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', { method: 'DELETE' }),
    onSuccess: () => {
      setTest(undefined)
      toast.success('Provider disconnected.')
      refresh()
    },
    onError,
  })

  const tryIt = useMutation({
    mutationFn: () =>
      teamFetch<TestResult>('/self-hosted/company-sign-in/test', { method: 'POST' }),
    onSuccess: (result) => {
      setTest(result)
      toast.success('Reached the provider.')
    },
    onError,
  })

  const addRule = useMutation({
    mutationFn: () =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({
          action: 'domain-rule',
          domain: ruleDomain,
          role: ruleRole,
          ...(status?.needsOrg ? { org: ruleOrg } : {}),
        }),
      }),
    onSuccess: () => {
      setRuleDomain('')
      setRuleOrg('')
      refresh()
    },
    onError,
  })

  const allowOwners = useMutation({
    mutationFn: (allow: boolean) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action: 'owner-logins', allow }),
      }),
    onSuccess: refresh,
    onError,
  })

  const settle = useMutation({
    mutationFn: ({ one, action }: { one: WaitingAccount; action: 'let-in' | 'turn-away' }) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action, login: one.login, account: one.account }),
      }),
    onSettled: refresh,
    onError,
  })

  const removeRule = useMutation({
    mutationFn: (domain: string) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'DELETE',
        body: JSON.stringify({ action: 'domain-rule', domain }),
      }),
    onSuccess: refresh,
    onError,
  })

  if (!isOwner) {
    return (
      <Admonition
        type="default"
        title="Owners only"
        description="Only an owner of this organization can set up company sign-in."
      />
    )
  }

  const onConnect = (event: FormEvent) => {
    event.preventDefault()
    connect.mutate()
  }
  const onAddRule = (event: FormEvent) => {
    event.preventDefault()
    addRule.mutate()
  }

  return (
    <div className="flex flex-col gap-6">
      <section className={cardClass}>
        <div className="flex items-center justify-between">
          <h3 className="text-base text-foreground">OpenID provider</h3>
          {status?.configured ? (
            <Badge variant="success">Connected</Badge>
          ) : (
            <Badge variant="default">Not set up</Badge>
          )}
        </div>
        <p className="mt-1 text-sm text-foreground-light">
          People from your company sign in through this provider. Its discovery address must be
          served over HTTPS.
        </p>

        {status?.callbackUrl ? (
          <p className="mt-2 text-sm text-foreground-light">
            Enter this redirect address at the provider:{' '}
            <code className="break-all text-foreground">{status.callbackUrl}</code>
          </p>
        ) : null}

        {status?.configured ? (
          <div className="mt-4 flex flex-col gap-3">
            <dl className="grid grid-cols-[8rem_1fr] gap-y-1 text-sm">
              <dt className="text-foreground-light">Issuer</dt>
              <dd className="text-foreground break-all">{status.issuer}</dd>
              <dt className="text-foreground-light">Client id</dt>
              <dd className="text-foreground break-all">{status.clientId}</dd>
              {status.needsOrg ? (
                <>
                  <dt className="text-foreground-light">Organization</dt>
                  <dd className="text-foreground">
                    Checked by the <code>{status.orgClaim}</code> claim
                  </dd>
                </>
              ) : null}
            </dl>
            <div className="flex gap-2">
              <Button type="default" loading={tryIt.isPending} onClick={() => tryIt.mutate()}>
                Try it
              </Button>
              <Button
                type="danger"
                loading={disconnect.isPending}
                onClick={() => disconnect.mutate()}
              >
                Disconnect
              </Button>
            </div>
            {test ? (
              <Admonition
                type={test.ok ? 'default' : 'warning'}
                title={test.ok ? 'Reached the provider' : 'Could not reach the provider'}
                description={
                  test.ok
                    ? `Discovery at ${test.issuer} answered, with ${test.keyCount} signing key${
                        test.keyCount === 1 ? '' : 's'
                      }.`
                    : 'The provider did not answer as expected.'
                }
              />
            ) : null}
          </div>
        ) : null}

        <form className="mt-4 flex flex-col gap-3" onSubmit={onConnect}>
          <div className="flex flex-col gap-1">
            <Label_Shadcn_ htmlFor="company-issuer">Issuer or discovery URL</Label_Shadcn_>
            <Input_Shadcn_
              id="company-issuer"
              placeholder="https://login.example.com"
              value={issuer}
              onChange={(event) => setIssuer(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label_Shadcn_ htmlFor="company-client-id">Client id</Label_Shadcn_>
            <Input_Shadcn_
              id="company-client-id"
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label_Shadcn_ htmlFor="company-client-secret">Client secret</Label_Shadcn_>
            <Input_Shadcn_
              id="company-client-secret"
              type="password"
              placeholder={status?.configured ? 'Enter a new secret to replace the stored one' : ''}
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
            />
          </div>
          <div>
            <Button htmlType="submit" loading={connect.isPending}>
              {status?.configured ? 'Replace provider' : 'Connect provider'}
            </Button>
          </div>
        </form>
      </section>

      {status?.configured ? (
        <section className={cardClass}>
          <h3 className="text-base text-foreground">Domain rules</h3>
          <p className="mt-1 text-sm text-foreground-light">
            A person who signs in with an email at one of these domains is given the role below.
            Higher roles are given by invitation on the Team page.
          </p>

          <ul className="mt-4 flex flex-col divide-y divide-border">
            {(status.domainRules ?? []).length === 0 ? (
              <li className="py-3 text-sm text-foreground-light">No domain rules yet.</li>
            ) : (
              status.domainRules.map((rule) => (
                <li key={rule.domain} className="flex items-center justify-between py-3">
                  <div className="text-sm">
                    <span className="text-foreground">{rule.domain}</span>
                    <span className="text-foreground-light">
                      {' '}
                      &rarr; {roleLabel[rule.role]}
                      {rule.org ? ` (organization ${rule.org})` : ''}
                    </span>
                  </div>
                  <Button
                    type="text"
                    loading={removeRule.isPending && removeRule.variables === rule.domain}
                    onClick={() => removeRule.mutate(rule.domain)}
                  >
                    Remove
                  </Button>
                </li>
              ))
            )}
          </ul>

          <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={onAddRule}>
            <div className="flex flex-col gap-1">
              <Label_Shadcn_ htmlFor="rule-domain">Domain</Label_Shadcn_>
              <Input_Shadcn_
                id="rule-domain"
                placeholder="acme.com"
                value={ruleDomain}
                onChange={(event) => setRuleDomain(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label_Shadcn_>Role</Label_Shadcn_>
              <Select_Shadcn_
                value={ruleRole}
                onValueChange={(value) => setRuleRole(value as DomainRole)}
              >
                <SelectTrigger_Shadcn_ className="w-40">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  <SelectItem_Shadcn_ value="read_only">Read-only</SelectItem_Shadcn_>
                  <SelectItem_Shadcn_ value="developer">Developer</SelectItem_Shadcn_>
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
            </div>
            {status.needsOrg ? (
              <div className="flex flex-col gap-1">
                <Label_Shadcn_ htmlFor="rule-org">Organization</Label_Shadcn_>
                <Input_Shadcn_
                  id="rule-org"
                  placeholder={status.orgClaim === 'tid' ? 'tenant id' : 'domain'}
                  value={ruleOrg}
                  onChange={(event) => setRuleOrg(event.target.value)}
                />
              </div>
            ) : null}
            <Button htmlType="submit" loading={addRule.isPending}>
              Add rule
            </Button>
          </form>
        </section>
      ) : null}

      {status?.waiting?.length ? (
        <section className={cardClass}>
          <h2 className="text-base text-foreground">Another account wants to open a login</h2>
          <p className="mt-1 text-sm text-foreground-light">
            A login belongs to one account at your provider, because an address can go to somebody
            else. Let an account in only when it is the same person with a new account. If somebody
            new has the address, remove the old login on the Team page, and they get one of their
            own.
          </p>
          <ul className="mt-3 divide-y divide-border">
            {status.waiting.map((one) => (
              <li key={one.login} className="flex items-center justify-between gap-6 py-3">
                <div className="text-sm">
                  <span className="text-foreground">{one.email}</span>
                  <span className="text-foreground-light">
                    {one.name ? `, now used by ${one.name}` : ''} (
                    {new Date(one.at).toLocaleString()})
                  </span>
                </div>
                <div className="flex gap-2">
                  <Button
                    type="default"
                    disabled={settle.isPending}
                    onClick={() => settle.mutate({ one, action: 'turn-away' })}
                  >
                    Turn away
                  </Button>
                  <Button
                    type="primary"
                    disabled={settle.isPending}
                    onClick={() => settle.mutate({ one, action: 'let-in' })}
                  >
                    Let in
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {status?.configured && status.ownerLogins !== undefined ? (
        <section className={cardClass}>
          <div className="flex items-start justify-between gap-6">
            <div>
              <Label_Shadcn_ htmlFor="owner-logins" className="text-base text-foreground">
                Company sign-in may open owners&apos; and administrators&apos; logins
              </Label_Shadcn_>
              <p id="owner-logins-note" className="mt-1 text-sm text-foreground-light">
                While this is off, owners and administrators sign in with their password. When it is on,
                whoever controls their account at the provider can open this dashboard as them. A login
                with a second step always asks for the password and the code.
              </p>
            </div>
            <Switch
              id="owner-logins"
              aria-describedby="owner-logins-note"
              checked={status.ownerLogins}
              disabled={allowOwners.isPending}
              onCheckedChange={(allow) => allowOwners.mutate(allow)}
            />
          </div>
        </section>
      ) : null}

      {isPending ? <p className="text-sm text-foreground-light">Loading…</p> : null}
    </div>
  )
}

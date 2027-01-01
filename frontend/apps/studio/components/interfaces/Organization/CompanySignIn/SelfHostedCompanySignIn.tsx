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
} from 'ui'
import { Admonition } from 'ui-patterns'

import { teamFetch, useRoleIn } from '@/data/self-hosted-team/team'
import { ROLE } from '@/lib/api/self-hosted/team/roles'

/** The role a domain rule may grant. Higher roles are given by invitation on the Team page. */
type DomainRole = 'read_only' | 'developer'
type DomainRule = { domain: string; role: DomainRole; org?: string }

/** What the owner's page is allowed to see. The client secret never leaves the server. */
type CompanySignInStatus = {
  configured: boolean
  issuer: string | null
  clientId: string | null
  orgClaim: 'hd' | 'tid' | null
  needsOrg: boolean
  domainRules: DomainRule[]
  openOwnerLogins: boolean
  waiting?: WaitingEntry[]
  bindingsLost?: boolean
}

/** A provider account that has an existing login's address and waits for the owner to rule on it. */
type WaitingEntry = { login: string; email: string; name: string; account: string; at: string }

/** The shape the "try it" endpoint returns: the provider it reached, and how many keys it offered. */
type TestResult = {
  ok: boolean
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  keyCount: number
}

/** Where the provider sends the browser back. The owner registers this exact address at the provider. */
const CALLBACK_PATH = '/api/self-hosted/company-sign-in/callback'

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

  const setOwnerLogins = useMutation({
    mutationFn: (allowed: boolean) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action: 'owner-logins', allowed }),
      }),
    onSuccess: refresh,
    onError,
  })

  const redirectUri =
    typeof window !== 'undefined' ? `${window.location.origin}${CALLBACK_PATH}` : CALLBACK_PATH
  const copyRedirectUri = () => {
    navigator.clipboard?.writeText(redirectUri).then(
      () => toast.success('Redirect URL copied.'),
      () => {}
    )
  }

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

  const removeRule = useMutation({
    mutationFn: (domain: string) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'DELETE',
        body: JSON.stringify({ action: 'domain-rule', domain }),
      }),
    onSuccess: refresh,
    onError,
  })

  const settleWaiting = useMutation({
    mutationFn: (vars: { login: string; account: string; letIn: boolean }) =>
      teamFetch<CompanySignInStatus>('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({
          action: vars.letIn ? 'let-in' : 'turn-away',
          login: vars.login,
          account: vars.account,
        }),
      }),
    onSuccess: (_result, vars) => {
      toast.success(vars.letIn ? 'Let in. They can sign in now.' : 'Turned away.')
      refresh()
    },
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
      {status?.bindingsLost ? (
        <Admonition
          type="warning"
          title="The record of who may sign in is missing"
          description="A provider is set, but the file that remembers which provider account opens which login is gone — most likely this server was restored or moved without its keys volume. Until it is back, the first account to sign in with a member's address would take that login. Restore the keys volume alongside the database, or remove and re-add each affected member so they bind again."
        />
      ) : null}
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

        <div className="mt-3 flex flex-col gap-1">
          <Label_Shadcn_>Redirect URL</Label_Shadcn_>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded bg-surface-200 px-2 py-1 text-xs text-foreground">
              {redirectUri}
            </code>
            <Button type="default" onClick={copyRedirectUri}>
              Copy
            </Button>
          </div>
          <p className="text-xs text-foreground-light">
            Register this exact address as the redirect (callback) URL at your provider.
          </p>
        </div>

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
                      }. Token endpoint ${test.tokenEndpoint}.`
                    : 'The provider did not answer as expected.'
                }
              />
            ) : null}

            <label className="mt-2 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={!!status.openOwnerLogins}
                disabled={setOwnerLogins.isPending}
                onChange={(event) => setOwnerLogins.mutate(event.target.checked)}
              />
              <span>
                <span className="text-foreground">Let company sign-in open owner and admin logins</span>
                <span className="block text-foreground-light">
                  Off by default. While off, someone who already has the Owner or Administrator role
                  signs in with their password, so taking over the provider cannot reach an owner’s
                  dashboard. Domain rules still grant only Read-only or Developer.
                </span>
              </span>
            </label>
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
            <p className="text-xs text-foreground-light">
              Paste the issuer or the full <code>/.well-known/openid-configuration</code> URL. For
              Microsoft Entra, use your own tenant’s address
              (<code>https://login.microsoftonline.com/&lt;your-tenant-id&gt;/v2.0</code>), not{' '}
              <code>/common</code>, and turn on the <code>xms_edov</code> optional claim so email is
              verified. For Auth0, keep the trailing slash exactly as Auth0 shows it.
            </p>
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

      {status?.configured && (status.waiting ?? []).length > 0 ? (
        <section className={cardClass}>
          <h3 className="text-base text-foreground">Waiting to be let in</h3>
          <p className="mt-1 text-sm text-foreground-light">
            An account at your provider signed in with the address of a login that another account
            already opens. Only let it in if you are sure it is the same person; otherwise turn it
            away. Nobody is signed in while they wait.
          </p>

          <ul className="mt-4 flex flex-col divide-y divide-border">
            {(status.waiting ?? []).map((entry) => (
              <li key={entry.login} className="flex items-center justify-between gap-4 py-3">
                <div className="text-sm">
                  <span className="text-foreground">{entry.email}</span>
                  {entry.name ? <span className="text-foreground-light"> ({entry.name})</span> : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="default"
                    loading={
                      settleWaiting.isPending &&
                      settleWaiting.variables?.login === entry.login &&
                      settleWaiting.variables?.letIn === true
                    }
                    onClick={() =>
                      settleWaiting.mutate({ login: entry.login, account: entry.account, letIn: true })
                    }
                  >
                    Let in
                  </Button>
                  <Button
                    type="text"
                    loading={
                      settleWaiting.isPending &&
                      settleWaiting.variables?.login === entry.login &&
                      settleWaiting.variables?.letIn === false
                    }
                    onClick={() =>
                      settleWaiting.mutate({ login: entry.login, account: entry.account, letIn: false })
                    }
                  >
                    Turn away
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {isPending ? <p className="text-sm text-foreground-light">Loading…</p> : null}
    </div>
  )
}

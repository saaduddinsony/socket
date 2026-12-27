import { useParams } from 'common'
import { Check, Globe, Loader2, RotateCw } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Checkbox_Shadcn_, cn, Input_Shadcn_, Label_Shadcn_ } from 'ui'
import { Input } from 'ui-patterns/DataInputs/Input'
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
import { SimpleCodeBlock } from 'ui-patterns/SimpleCodeBlock'

import { forwardingExample } from './CustomDomainPanel.utils'
import AlertError from '@/components/ui/AlertError'
import {
  useSelfHostedCustomDomain,
  type CustomDomain,
  type CustomDomainInfo,
} from '@/data/custom-domains/self-hosted-custom-domain-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

/** Self-hosted: give a project a domain of its own, with a certificate. */
export const CustomDomainPanel = () => {
  const { ref } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { query, add, check, activate, remove } = useSelfHostedCustomDomain(ref)
  const { data: info, error, isPending } = query

  const isStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'
  // A schema in the default database has no API of its own, so no domain either
  if (project === undefined || (ref !== 'default' && !isStack)) return null

  const showError = (error: Error) => toast.error(error.message)

  return (
    <PageSection id="custom-domains">
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Custom domain</PageSectionTitle>
          <PageSectionDescription>
            Let your apps reach this project at an address of your own, like api.example.com
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>

      <PageSectionContent>
        {error ? (
          <AlertError error={error} subject="Failed to load the custom domain" />
        ) : isPending ? (
          <GenericSkeletonLoader />
        ) : (
          <div className="rounded-md border border-default bg-surface-100">
            {info.domain ? (
              <DomainSetup
                info={info}
                domain={info.domain}
                isChecking={check.isPending}
                isActivating={activate.isPending}
                isRemoving={remove.isPending}
                onCheck={(proxied) => check.mutate({ proxied }, { onError: showError })}
                onActivate={() =>
                  activate.mutate(undefined, {
                    onSuccess: () => toast.success('The project uses its own domain now'),
                    onError: showError,
                  })
                }
                onRemove={(done) =>
                  remove.mutate(undefined, {
                    onSuccess: () => toast.success('The domain was removed'),
                    onError: showError,
                    onSettled: done,
                  })
                }
              />
            ) : (
              <AddDomain
                info={info}
                isAdding={add.isPending}
                onAdd={(hostname) => add.mutate({ hostname }, { onError: showError })}
              />
            )}
          </div>
        )}
      </PageSectionContent>
    </PageSection>
  )
}

const AddDomain = ({
  info,
  isAdding,
  onAdd,
}: {
  info: CustomDomainInfo
  isAdding: boolean
  onAdd: (hostname: string) => void
}) => {
  const [hostname, setHostname] = useState('')
  const isUnavailable = info.mode === 'unavailable'

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (hostname.trim()) onAdd(hostname)
  }

  return (
    <form onSubmit={submit} className="space-y-3 p-4">
      <Label_Shadcn_ htmlFor="custom-domain">Domain</Label_Shadcn_>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input_Shadcn_
          id="custom-domain"
          className="flex-1"
          placeholder="api.example.com"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={hostname}
          disabled={isUnavailable || isAdding}
          onChange={(event) => setHostname(event.target.value)}
        />
        <Button
          htmlType="submit"
          type="default"
          icon={<Globe />}
          loading={isAdding}
          disabled={isUnavailable || !hostname.trim()}
        >
          Add domain
        </Button>
      </div>
      <p className="text-sm text-foreground-lighter">
        {isUnavailable
          ? info.reason
          : 'The current address of the project keeps working. The dashboard stays where it is.'}
      </p>
    </form>
  )
}

const STATE_BADGE: Record<
  CustomDomain['state'],
  { label: string; variant: 'default' | 'warning' | 'success' }
> = {
  dns: { label: 'Waiting for DNS', variant: 'warning' },
  proxy: { label: 'Waiting for your proxy', variant: 'warning' },
  certificate: { label: 'Getting a certificate', variant: 'warning' },
  ready: { label: 'Ready to use', variant: 'success' },
  active: { label: 'Active', variant: 'success' },
}

const Step = ({
  title,
  isDone,
  isCurrent,
  children,
}: {
  title: string
  isDone: boolean
  isCurrent: boolean
  children?: ReactNode
}) => (
  <li className="flex gap-3">
    <span
      aria-hidden
      className={cn(
        'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
        isDone ? 'border-brand bg-brand-200 text-brand' : 'border-strong text-foreground-lighter'
      )}
    >
      {isDone ? (
        <Check size={12} strokeWidth={3} />
      ) : isCurrent ? (
        <Loader2 size={12} className="animate-spin motion-reduce:animate-none" />
      ) : null}
    </span>
    <div className="min-w-0 flex-1 space-y-3">
      <p className={cn('text-sm', isDone || isCurrent ? 'text-foreground' : 'text-foreground-light')}>
        {title}
        <span className="sr-only">
          {isDone ? ' (done)' : isCurrent ? ' (in progress)' : ' (later)'}
        </span>
      </p>
      {isCurrent && children}
    </div>
  </li>
)

const DomainSetup = ({
  info,
  domain,
  isChecking,
  isActivating,
  isRemoving,
  onCheck,
  onActivate,
  onRemove,
}: {
  info: CustomDomainInfo
  domain: CustomDomain
  isChecking: boolean
  isActivating: boolean
  isRemoving: boolean
  onCheck: (proxied?: boolean) => void
  onActivate: () => void
  onRemove: (done: () => void) => void
}) => {
  const [isRemoveOpen, setIsRemoveOpen] = useState(false)
  const badge = STATE_BADGE[domain.state]
  const isWorking = domain.state === 'ready' || domain.state === 'active'
  const isManual = domain.state === 'proxy' || (domain.state === 'dns' && info.mode === 'manual')

  const problem = domain.detail && (
    <p className="text-sm text-foreground-light" role="status">
      {domain.detail}
    </p>
  )

  return (
    <div className="divide-y divide-default">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-4">
        <Globe size={16} strokeWidth={1.5} className="shrink-0 text-foreground-lighter" />
        {isWorking ? (
          <a
            href={`https://${domain.hostname}/auth/v1/health`}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 break-all text-sm text-foreground underline-offset-2 hover:underline"
          >
            {domain.hostname}
          </a>
        ) : (
          <span className="min-w-0 break-all text-sm text-foreground">{domain.hostname}</span>
        )}
        <Badge variant={badge.variant}>{badge.label}</Badge>
        <div className="flex gap-2 sm:ml-auto">
          <Button
            type="default"
            icon={<RotateCw />}
            loading={isChecking}
            onClick={() => onCheck(undefined)}
          >
            Check now
          </Button>
          <Button type="default" onClick={() => setIsRemoveOpen(true)}>
            Remove
          </Button>
        </div>
      </div>

      {domain.state === 'active' ? (
        <div className="space-y-2 p-4 text-sm text-foreground-light">
          <p>
            Your apps, the links in emails and sign-ins with other services use{' '}
            <span className="text-foreground">https://{domain.hostname}</span>. The first address of
            the project still works.
          </p>
          <p>
            For Google, GitHub and other sign-in services, allow{' '}
            <code className="break-all text-code-inline">
              https://{domain.hostname}/auth/v1/callback
            </code>{' '}
            as a redirect address in their settings.
          </p>
          {problem}
        </div>
      ) : (
        <ol className="space-y-5 p-4">
          <Step
            title="Point the name to this server"
            isDone={domain.state !== 'dns'}
            isCurrent={domain.state === 'dns'}
          >
            {info.record ? (
              <>
                <p className="text-sm text-foreground-light">
                  Add this record where you manage the DNS of your domain.
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[5rem_1fr_1fr]">
                  <Field label="Type" value={info.record.type} />
                  <Field label="Name" value={domain.hostname} />
                  <Field label="Value" value={info.record.value} />
                </div>
              </>
            ) : (
              <p className="text-sm text-foreground-light">
                This server has no public address in its settings, so point the name to the address
                you know it by. API_EXTERNAL_URL in .env is where the public address goes.
              </p>
            )}
            {problem}
            <div className="flex items-start gap-2">
              <Checkbox_Shadcn_
                id="domain-proxied"
                className="mt-0.5"
                checked={domain.proxied}
                disabled={isChecking}
                onCheckedChange={(checked) => onCheck(checked === true)}
              />
              <Label_Shadcn_ htmlFor="domain-proxied" className="text-sm text-foreground-light">
                The name goes through Cloudflare or another service first, so it shows the address
                of that service
              </Label_Shadcn_>
            </div>
          </Step>

          {isManual ? (
            <Step
              title="Send the domain to Socket in your own proxy"
              isDone={isWorking}
              isCurrent={domain.state === 'proxy'}
            >
              <p className="text-sm text-foreground-light">
                {info.reason}, so Socket cannot answer for the domain itself. Set the domain up
                there, with its certificate. This is how it looks in nginx. 8000 is the port of
                Socket, KONG_HTTP_PORT in .env.
              </p>
              <SimpleCodeBlock className="nginx">
                {forwardingExample(domain.hostname, info.forward.path)}
              </SimpleCodeBlock>
              {problem}
            </Step>
          ) : (
            <Step
              title="Get a certificate for HTTPS"
              isDone={isWorking}
              isCurrent={domain.state === 'certificate'}
            >
              <p className="text-sm text-foreground-light">
                Socket asks for one and renews it by itself. This takes a few minutes at most.
              </p>
              {problem}
            </Step>
          )}

          <Step
            title="Make it the address of this project"
            isDone={false}
            isCurrent={domain.state === 'ready'}
          >
            <p className="text-sm text-foreground-light">
              The domain works. Use it, and the dashboard shows it to you, and links in emails and
              sign-ins with other services go through it. Before that, allow{' '}
              <code className="break-all text-code-inline">
                https://{domain.hostname}/auth/v1/callback
              </code>{' '}
              as a redirect address at every sign-in service you use, like Google or GitHub.
            </p>
            <Button type="primary" loading={isActivating} onClick={onActivate}>
              Use this domain
            </Button>
          </Step>
        </ol>
      )}

      <ConfirmationModal
        variant="destructive"
        visible={isRemoveOpen}
        loading={isRemoving}
        title={`Remove ${domain.hostname}?`}
        confirmLabel="Remove domain"
        confirmLabelLoading="Removing domain"
        onCancel={() => setIsRemoveOpen(false)}
        onConfirm={() => onRemove(() => setIsRemoveOpen(false))}
      >
        <p className="text-sm text-foreground-light">
          {isWorking
            ? 'Apps that use this domain stop working until they use the first address of the project again. No data is removed.'
            : 'The project keeps its current address. No data is removed.'}
        </p>
      </ConfirmationModal>
    </div>
  )
}

const Field = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0 space-y-1">
    <p className="text-xs text-foreground-lighter">{label}</p>
    <Input readOnly copy size="small" className="font-mono" value={value} aria-label={label} />
  </div>
)

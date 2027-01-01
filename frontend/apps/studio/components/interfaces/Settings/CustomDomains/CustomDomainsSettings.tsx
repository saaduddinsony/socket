import { Check, CircleDashed, Clock, Copy, Loader2, RefreshCw, Trash2, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  copyToClipboard,
  Input_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { canForce, edgeNote, isSettling, summarize, type Step } from './CustomDomains.utils'
import {
  useAddProjectDomainMutation,
  useCheckProjectDomainMutation,
  useProjectDomainsQuery,
  useRemoveProjectDomainMutation,
  type CustomDomain,
} from '@/data/project-domains/project-domains-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

const StepIcon = ({ state }: { state: Step['state'] }) => {
  if (state === 'done') return <Check size={16} className="mt-0.5 shrink-0 text-brand-600" />
  if (state === 'problem')
    return <TriangleAlert size={16} className="mt-0.5 shrink-0 text-destructive-600" />
  if (state === 'waiting') return <Clock size={16} className="mt-0.5 shrink-0 text-warning" />
  return <CircleDashed size={16} className="mt-0.5 shrink-0 text-foreground-lighter" />
}

const StepRow = ({ title, step, children }: { title: string; step: Step; children?: React.ReactNode }) => (
  <li className="flex gap-3">
    <StepIcon state={step.state} />
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <p className="text-sm text-foreground">{title}</p>
      <p className="break-words text-sm text-foreground-light">{step.text}</p>
      {children}
    </div>
  </li>
)

const CopyValue = ({ label, value }: { label: string; value: string }) => (
  <div className="flex min-w-0 flex-col gap-1">
    <span className="text-xs text-foreground-lighter">{label}</span>
    <button
      type="button"
      className="group flex min-w-0 items-center gap-2 text-left"
      onClick={() => copyToClipboard(value, () => toast.success(`${label} copied`))}
      aria-label={`Copy ${label.toLowerCase()} ${value}`}
    >
      <code className="truncate font-mono text-sm text-foreground">{value}</code>
      <Copy size={12} className="shrink-0 text-foreground-lighter group-hover:text-foreground" />
    </button>
  </div>
)

const DomainCard = ({
  domain,
  hasOwnAddress,
  isChecking,
  onCheck,
  onForce,
  onRemove,
}: {
  domain: CustomDomain
  hasOwnAddress: boolean
  isChecking: boolean
  onCheck: () => void
  onForce: () => void
  onRemove: () => void
}) => {
  const summary = summarize(domain)
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h3 className="truncate font-mono text-sm text-foreground">{domain.domain}</h3>
          <Badge variant={summary.tone}>{summary.label}</Badge>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="default"
            icon={isChecking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            disabled={isChecking}
            onClick={onCheck}
          >
            {isChecking ? 'Checking' : 'Check now'}
          </Button>
          <Button
            type="text"
            className="px-1.5"
            icon={<Trash2 />}
            aria-label={`Remove ${domain.domain}`}
            onClick={onRemove}
          />
        </div>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-5">
          <StepRow title="1. DNS record" step={summary.dns}>
            {domain.records.length > 0 ? (
              <div className="flex flex-col gap-3 rounded-2xl border border-default bg-surface-75 p-4">
                <p className="text-xs text-foreground-lighter">
                  Add this where the domain is registered:
                </p>
                {domain.records.map((record) => (
                  <div
                    key={`${record.type}-${record.value}`}
                    className="grid grid-cols-1 gap-3 sm:grid-cols-[72px_1fr_1fr]"
                  >
                    <div className="flex flex-col gap-1">
                      <span className="text-xs text-foreground-lighter">Type</span>
                      <code className="font-mono text-sm text-foreground">{record.type}</code>
                    </div>
                    <CopyValue label="Name" value={record.name} />
                    <CopyValue label="Value" value={record.value} />
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-foreground-light">
                Add an A record for <code className="text-code-inline">{domain.domain}</code> with
                the public address of this server. Socket cannot name the address, because{' '}
                <code className="text-code-inline">API_EXTERNAL_URL</code> in the .env file is not
                set to a public address.
              </p>
            )}
            {canForce(domain) && (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-sm text-foreground-light">
                  Behind a proxy such as Cloudflare the record shows the proxy&apos;s address.
                </p>
                <Button type="default" disabled={isChecking} onClick={onForce}>
                  Use it anyway
                </Button>
              </div>
            )}
          </StepRow>
          <StepRow title="2. Reaches Socket" step={summary.reach} />
          <StepRow title="3. Certificate" step={summary.certificate} />
        </ol>
      </CardContent>
      {domain.active && (
        <CardFooter className="flex-col items-start gap-1">
          <p className="text-sm text-foreground-light">
            {hasOwnAddress
              ? 'Use this address in your app instead of the project’s address on the server. The keys stay the same.'
              : 'This domain reaches everything the server’s own address does, the dashboard included. The keys stay the same.'}
          </p>
          <CopyValue label="API address" value={`https://${domain.domain}`} />
        </CardFooter>
      )}
    </Card>
  )
}

export const CustomDomainsSettings = () => {
  const { data: project } = useSelectedProjectQuery()
  const ref = project?.ref
  const isStackProject = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'

  const { data, error, isPending } = useProjectDomainsQuery(ref)
  const { mutate: add, isPending: isAdding } = useAddProjectDomainMutation(ref)
  const { mutate: check, isPending: isChecking, variables: checking } =
    useCheckProjectDomainMutation(ref)
  const { mutate: remove, isPending: isRemoving } = useRemoveProjectDomainMutation(ref)

  const [name, setName] = useState('')
  const [toRemove, setToRemove] = useState<CustomDomain | null>(null)

  // A certificate arrives up to a minute after the domain is first served. Look again a few
  // times by itself, so the page turns to "Working" without another click.
  const looks = useRef<Record<string, number>>({})
  const settling = (data?.domains ?? []).filter(isSettling)
  const settlingKey = settling.map((domain) => domain.id).join(',')
  useEffect(() => {
    if (!settlingKey || isChecking) return
    const next = settlingKey.split(',').find((id) => (looks.current[id] ?? 0) < 6)
    if (!next) return
    const timer = setTimeout(() => {
      looks.current[next] = (looks.current[next] ?? 0) + 1
      check({ id: next })
    }, 15_000)
    return () => clearTimeout(timer)
  }, [settlingKey, isChecking, check, data])

  const onAdd = () => {
    add(name, {
      onSuccess: (domain) => {
        setName('')
        toast.success(`${domain.domain} was added. Add its DNS record, then check it.`)
        check({ id: domain.id })
      },
      onError: (failure) => toast.error(failure.message),
    })
  }

  const note = edgeNote(data?.edge)

  return (
    <PageSection>
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Custom domains</PageSectionTitle>
          <PageSectionDescription>
            Serve this project&apos;s API under a domain you own, such as api.example.com, with a
            certificate that renews by itself
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>
      <PageSectionContent className="flex flex-col gap-6">
        {isPending ? (
          <GenericSkeletonLoader />
        ) : error || !data ? (
          <Admonition
            type="warning"
            title="The custom domains could not be read"
            description={error?.message ?? 'Reload the page to try again.'}
          />
        ) : (
          <>
            <Card>
              <CardContent>
                <form
                  className="flex flex-col gap-3 sm:flex-row sm:items-end"
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (name.trim()) onAdd()
                  }}
                >
                  <label className="flex flex-1 flex-col gap-2">
                    <span className="text-sm text-foreground">Domain</span>
                    <Input_Shadcn_
                      value={name}
                      placeholder="api.example.com"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </label>
                  <Button
                    htmlType="submit"
                    type="primary"
                    loading={isAdding}
                    disabled={!name.trim() || isAdding}
                  >
                    Add domain
                  </Button>
                </form>
              </CardContent>
            </Card>

            {data.domains.length > 0 && note && (
              <Admonition type={note.type} title={note.title} description={note.text} />
            )}

            {data.domains.length === 0 ? (
              <p className="text-sm text-foreground-light">
                No custom domain yet.{' '}
                {isStackProject
                  ? 'The project answers under its address on this server.'
                  : 'This project answers under the address of the server.'}
              </p>
            ) : (
              data.domains.map((domain) => (
                <DomainCard
                  key={domain.id}
                  domain={domain}
                  hasOwnAddress={isStackProject}
                  isChecking={isChecking && checking?.id === domain.id}
                  onCheck={() =>
                    check({ id: domain.id }, { onError: (failure) => toast.error(failure.message) })
                  }
                  onForce={() =>
                    check(
                      { id: domain.id, force: true },
                      { onError: (failure) => toast.error(failure.message) }
                    )
                  }
                  onRemove={() => setToRemove(domain)}
                />
              ))
            )}

            <p className="text-xs text-foreground-lighter">
              Links in the emails this project sends keep using the server&apos;s address. Custom
              domains and their certificates are not part of a backup: after moving to another
              server, point the domains there and they get new certificates.
            </p>
          </>
        )}
      </PageSectionContent>

      <ConfirmationModal
        variant="destructive"
        visible={!!toRemove}
        loading={isRemoving}
        title={`Remove ${toRemove?.domain ?? 'this domain'}?`}
        confirmLabel="Remove domain"
        confirmLabelLoading="Removing"
        onCancel={() => setToRemove(null)}
        onConfirm={() =>
          toRemove &&
          remove(toRemove.id, {
            onSuccess: () => {
              toast.success(`${toRemove.domain} was removed`)
              setToRemove(null)
            },
            onError: (failure) => toast.error(failure.message),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          Apps that use this address stop working at once. The project keeps answering under its
          address on the server.
        </p>
      </ConfirmationModal>
    </PageSection>
  )
}

import { Check, ShieldAlert } from 'lucide-react'
import { useTheme } from 'next-themes'
import { useEffect, useState } from 'react'
import { Button, cn } from 'ui'

import { BASE_PATH } from '@/lib/constants'

type ConsentDetails = {
  app: { name: string; kind: 'known' | 'metadata' | 'registered'; host: string | null }
  returnsTo: string
  returnsToThisComputer: boolean
  project: { ref: string; name: string }
  asksToWrite: boolean
  mayApproveRead: boolean
  mayApproveWrite: boolean
  idleDays: number
  signedInAs: string
}

type State =
  | { step: 'loading' }
  | { step: 'refused'; message: string }
  | { step: 'ask'; details: ConsentDetails }
  | { step: 'leaving' }

const API = `${BASE_PATH}/api/self-hosted/oauth/authorize`

/** What the app sent, exactly as it arrived in the address. The server checks it again. */
function sentRequest(): Record<string, string> {
  const request: Record<string, string> = {}
  new URLSearchParams(window.location.search).forEach((value, name) => {
    if (!(name in request)) request[name] = value
  })
  return request
}

const whoMadeIt = (app: ConsentDetails['app']) => {
  if (app.kind === 'known') return `Recognised: this is ${app.name}, described at ${app.host}.`
  if (app.kind === 'metadata') {
    // Shown by its address when it gave no name, or one that belongs to a recognised app
    return app.name === app.host
      ? `Its description is at ${app.host}. Socket cannot confirm who made it.`
      : `That is what it calls itself, in a description at ${app.host}. Socket cannot confirm who made it.`
  }
  return app.name === 'An app'
    ? 'It registered itself with this server, and Socket cannot confirm who made it.'
    : 'That is what it calls itself. It registered itself with this server, and Socket cannot confirm who made it.'
}

/**
 * The page a person lands on when an app asks to connect to a project ("Sign in with
 * Socket"). It says which app, which project, where the answer goes and what the app may do,
 * and nothing is given until they press Allow.
 */
export const ConnectAppConsent = () => {
  const { resolvedTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  const [state, setState] = useState<State>({ step: 'loading' })
  const [write, setWrite] = useState(false)
  const [sending, setSending] = useState<'allow' | 'deny'>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    setMounted(true)
    let cancelled = false
    fetch(`${API}${window.location.search}`, { headers: { Accept: 'application/json' } })
      .then(async (response) => {
        const body = await response.json().catch(() => undefined)
        if (cancelled) return
        if (response.ok) setState({ step: 'ask', details: body })
        else {
          setState({
            step: 'refused',
            message: body?.error?.message ?? 'Socket could not read this sign-in request.',
          })
        }
      })
      .catch(() => {
        if (!cancelled) setState({ step: 'refused', message: 'Could not reach the server.' })
      })
    return () => {
      cancelled = true
    }
  }, [])

  const decide = async (decision: 'allow' | 'deny') => {
    if (sending) return
    setSending(decision)
    setError(undefined)
    try {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request: sentRequest(), decision, write }),
      })
      const body = await response.json().catch(() => undefined)
      if (response.ok && typeof body?.redirect_to === 'string') {
        setState({ step: 'leaving' })
        window.location.assign(body.redirect_to)
        return
      }
      setError(body?.error?.message ?? 'That did not work. Please try again.')
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    }
    setSending(undefined)
  }

  const logo =
    mounted && resolvedTheme?.includes('dark')
      ? `${BASE_PATH}/img/socket-light-logo.svg`
      : `${BASE_PATH}/img/socket-dark-logo.svg`

  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-studio px-5 py-10">
      <div className="w-full max-w-[460px]">
        <img src={logo} alt="Socket" className="mb-8 h-7" />

        <div className="rounded-[24px] border border-default bg-surface-100 p-6 sm:p-8">
          {state.step === 'loading' && (
            <p className="text-sm text-foreground-light" role="status">
              Reading the request…
            </p>
          )}

          {state.step === 'leaving' && (
            <p className="text-sm text-foreground-light" role="status">
              Taking you back to the app…
            </p>
          )}

          {state.step === 'refused' && (
            <div role="alert">
              <h1 className="text-2xl text-foreground">This app cannot be connected</h1>
              <p className="mt-3 text-sm text-foreground-light">{state.message}</p>
              <p className="mt-3 text-sm text-foreground-light">
                Nothing was shared. You can close this page.
              </p>
            </div>
          )}

          {state.step === 'ask' && (
            <Consent
              details={state.details}
              write={write}
              onWriteChange={setWrite}
              sending={sending}
              error={error}
              onDecide={decide}
            />
          )}
        </div>
      </div>
    </div>
  )
}

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-1 border-t border-default py-4 first:border-t-0 first:pt-0">
    <dt className="text-xs uppercase tracking-wide text-foreground-lighter">{label}</dt>
    <dd className="text-sm text-foreground">{children}</dd>
  </div>
)

const Choice = ({
  selected,
  disabled,
  title,
  children,
  onSelect,
}: {
  selected: boolean
  disabled?: boolean
  title: string
  children: React.ReactNode
  onSelect: () => void
}) => (
  <button
    type="button"
    role="radio"
    aria-checked={selected}
    disabled={disabled}
    onClick={onSelect}
    className={cn(
      'flex w-full items-start gap-3 rounded-2xl border p-4 text-left transition-colors',
      selected ? 'border-foreground bg-surface-200' : 'border-default hover:border-strong',
      disabled && 'cursor-not-allowed opacity-50'
    )}
  >
    <span
      className={cn(
        'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
        selected ? 'border-foreground bg-foreground text-background' : 'border-strong'
      )}
      aria-hidden
    >
      {selected && <Check size={10} strokeWidth={4} />}
    </span>
    <span className="flex flex-col gap-1">
      <span className="text-sm text-foreground">{title}</span>
      <span className="text-sm text-foreground-light">{children}</span>
    </span>
  </button>
)

const READS =
  "It can read every table of this project and all the data in them, including the accounts of your users, and also the project's logs, its address and its public key. It cannot change anything."

const Consent = ({
  details,
  write,
  onWriteChange,
  sending,
  error,
  onDecide,
}: {
  details: ConsentDetails
  write: boolean
  onWriteChange: (write: boolean) => void
  sending?: 'allow' | 'deny'
  error?: string
  onDecide: (decision: 'allow' | 'deny') => void
}) => {
  const { app, project } = details
  const cannotApprove = !details.mayApproveRead

  return (
    <>
      <h1 className="text-2xl text-foreground">
        Connect {app.name} to {project.name}?
      </h1>
      <p className="mt-1 text-sm text-foreground-light">
        An app is asking for access to a project on this server. Allow it only if you started this
        yourself, just now.
      </p>

      <dl className="mt-6">
        <Row label="App">
          <span className="break-words">{app.name}</span>
          <span className="mt-1 block text-foreground-light">{whoMadeIt(app)}</span>
        </Row>
        <Row label="After you allow, you go to">
          <span className="break-all font-mono text-[13px]">{details.returnsTo}</span>
          {details.returnsToThisComputer && (
            <span className="mt-2 flex items-start gap-2 text-foreground-light">
              <ShieldAlert size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden />
              <span>
                That is a program on the computer you are using. Any program on it could be asking,
                so only continue if you just started connecting from one.
              </span>
            </span>
          )}
        </Row>
        <Row label="Project">
          {project.name}{' '}
          <span className="font-mono text-[13px] text-foreground-light">{project.ref}</span>
        </Row>
      </dl>

      <div className="mt-2">
        <p
          className="mb-2 text-xs uppercase tracking-wide text-foreground-lighter"
          id="access-label"
        >
          What it may do
        </p>
        {details.asksToWrite ? (
          <div role="radiogroup" aria-labelledby="access-label" className="flex flex-col gap-2">
            <Choice selected={!write} title="Read only" onSelect={() => onWriteChange(false)}>
              {READS}
            </Choice>
            <Choice
              selected={write}
              disabled={!details.mayApproveWrite}
              title="Read and write"
              onSelect={() => onWriteChange(true)}
            >
              {details.mayApproveWrite
                ? 'It can also change and delete data and tables, and run any SQL. The app decides what to run, so choose this only for a project you could restore.'
                : 'Your role in this project does not allow giving an app write access.'}
            </Choice>
          </div>
        ) : (
          <p className="rounded-2xl border border-default p-4 text-sm text-foreground-light">
            <span className="block text-foreground">Read only</span>
            {READS}
          </p>
        )}
      </div>

      <p className="mt-4 text-sm text-foreground-light">
        The connection ends by itself after {details.idleDays} days without use. You can end it at
        any time under Account, Access Tokens, Connected apps.
      </p>

      {cannotApprove && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Your role in this project does not allow connecting apps. Ask an owner.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="default"
          size="large"
          className="rounded-full"
          loading={sending === 'deny'}
          disabled={!!sending}
          onClick={() => onDecide('deny')}
        >
          Cancel
        </Button>
        <Button
          size="large"
          className="rounded-full"
          loading={sending === 'allow'}
          disabled={!!sending || cannotApprove}
          onClick={() => onDecide('allow')}
        >
          {write ? 'Allow reading and writing' : 'Allow reading'}
        </Button>
      </div>

      <p className="mt-6 text-center text-xs text-foreground-lighter">
        Signed in to this dashboard as {details.signedInAs}
      </p>
    </>
  )
}

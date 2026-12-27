import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import qrcode from 'qrcode-generator'
import { FormEvent, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, copyToClipboard, Input_Shadcn_, Label_Shadcn_ } from 'ui'

import { selfHostedTeamKeys, teamFetch, useSignedInPerson } from '@/data/self-hosted-team/team'
import { MIN_PASSWORD_LENGTH } from '@/lib/api/self-hosted/team/password-rules'

type TwoStepStatus = { enabled: boolean; enabled_at: string | null; recovery_codes_left: number }
type Enrolment = { secret: string; uri: string }

const cardClass = 'rounded-[24px] border border-default bg-surface-100 p-6'

/** The QR code an authenticator app scans, drawn in the browser. Nothing is sent anywhere. */
const QrCode = ({ text }: { text: string }) => {
  const svg = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()
    const size = qr.getModuleCount()
    let path = ''
    for (let row = 0; row < size; row++) {
      for (let column = 0; column < size; column++) {
        if (qr.isDark(row, column)) path += `M${column + 2} ${row + 2}h1v1h-1z`
      }
    }
    return { path, box: size + 4 }
  }, [text])

  return (
    // Always dark on white, whatever the theme: that is what cameras read best
    <svg
      viewBox={`0 0 ${svg.box} ${svg.box}`}
      width={196}
      height={196}
      role="img"
      aria-label="QR code for your authenticator app"
      className="rounded-xl"
      shapeRendering="crispEdges"
    >
      <rect width={svg.box} height={svg.box} fill="#ffffff" />
      <path d={svg.path} fill="#000000" />
    </svg>
  )
}

const TwoStep = () => {
  const queryClient = useQueryClient()
  const { data: status, isPending } = useQuery<TwoStepStatus>({
    queryKey: selfHostedTeamKeys.twoStep(),
    queryFn: () => teamFetch('/self-hosted/two-step'),
  })

  const [password, setPassword] = useState('')
  const [enrolment, setEnrolment] = useState<Enrolment>()
  const [code, setCode] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>()
  const [isTurningOff, setIsTurningOff] = useState(false)

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: selfHostedTeamKeys.twoStep() })
    queryClient.invalidateQueries({ queryKey: selfHostedTeamKeys.me() })
  }
  const onError = (error: Error) => toast.error(error.message)

  const start = useMutation({
    mutationFn: () =>
      teamFetch<Enrolment>('/self-hosted/two-step', {
        method: 'POST',
        body: JSON.stringify({ action: 'start', password }),
      }),
    onSuccess: (result) => {
      setEnrolment(result)
      setPassword('')
      setCode('')
    },
    onError,
  })

  const confirm = useMutation({
    mutationFn: () =>
      teamFetch<{ recovery_codes: string[] }>('/self-hosted/two-step', {
        method: 'POST',
        body: JSON.stringify({ action: 'confirm', code }),
      }),
    onSuccess: (result) => {
      setEnrolment(undefined)
      setCode('')
      setRecoveryCodes(result.recovery_codes)
      refresh()
    },
    onError,
  })

  const turnOff = useMutation({
    mutationFn: () =>
      teamFetch('/self-hosted/two-step', { method: 'DELETE', body: JSON.stringify({ code }) }),
    onSuccess: () => {
      setIsTurningOff(false)
      setCode('')
      setRecoveryCodes(undefined)
      toast.success('Two-step sign-in is off')
      refresh()
    },
    onError,
  })

  const submit = (mutation: { mutate: () => void; isPending: boolean }) => (event: FormEvent) => {
    event.preventDefault()
    if (!mutation.isPending) mutation.mutate()
  }

  return (
    <section className={cardClass} aria-labelledby="two-step-title">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="two-step-title" className="text-lg text-foreground">
          Two-step sign-in
        </h2>
        {!isPending && (
          <Badge variant={status?.enabled ? 'success' : 'default'}>
            {status?.enabled ? 'On' : 'Off'}
          </Badge>
        )}
      </div>
      <p className="mt-1 text-sm text-foreground-light">
        After your password, Socket asks for a 6-digit code from an authenticator app on your phone,
        such as Google Authenticator, Aegis, 1Password or Authy.
      </p>

      {recoveryCodes && (
        <div className="mt-5 rounded-2xl border border-strong p-4">
          <p className="text-sm text-foreground">
            Two-step sign-in is on. Save these recovery codes now.
          </p>
          <p className="mt-1 text-sm text-foreground-light">
            Each one works once in place of a code from the app, for when you do not have your
            phone. They are not shown again.
          </p>
          <ul className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 font-mono text-sm text-foreground sm:grid-cols-2">
            {recoveryCodes.map((recoveryCode) => (
              <li key={recoveryCode}>{recoveryCode}</li>
            ))}
          </ul>
          <div className="mt-4 flex gap-2">
            <Button
              type="default"
              className="rounded-full"
              onClick={() =>
                copyToClipboard(recoveryCodes.join('\n'), () => toast.success('Codes copied'))
              }
            >
              Copy codes
            </Button>
            <Button
              type="default"
              className="rounded-full"
              onClick={() => setRecoveryCodes(undefined)}
            >
              I saved them
            </Button>
          </div>
        </div>
      )}

      {!isPending && !status?.enabled && !enrolment && (
        <form onSubmit={submit(start)} className="mt-5 flex max-w-sm flex-col gap-3">
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="two-step-password">Your password, to start</Label_Shadcn_>
            <Input_Shadcn_
              id="two-step-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <Button
            htmlType="submit"
            className="self-start rounded-full"
            loading={start.isPending}
            disabled={!password}
          >
            Set up two-step sign-in
          </Button>
        </form>
      )}

      {enrolment && (
        <form onSubmit={submit(confirm)} className="mt-5 flex flex-col gap-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
            <QrCode text={enrolment.uri} />
            <div className="flex min-w-0 flex-col gap-2 text-sm text-foreground-light">
              <p>1. Scan this code with your authenticator app.</p>
              <p>If you cannot scan it, type this key into the app instead:</p>
              <code className="break-all rounded-lg bg-surface-200 px-2 py-1 text-foreground">
                {enrolment.secret.replace(/(.{4})/g, '$1 ').trim()}
              </code>
              <p>2. Type the 6-digit code the app shows.</p>
            </div>
          </div>
          <div className="flex max-w-sm flex-col gap-2">
            <Label_Shadcn_ htmlFor="two-step-code">Code from the app</Label_Shadcn_>
            <Input_Shadcn_
              id="two-step-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </div>
          <div className="flex gap-2">
            <Button
              htmlType="submit"
              className="rounded-full"
              loading={confirm.isPending}
              disabled={code.trim().length < 6}
            >
              Turn on
            </Button>
            <Button
              type="default"
              htmlType="button"
              className="rounded-full"
              onClick={() => setEnrolment(undefined)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {status?.enabled && !isTurningOff && (
        <div className="mt-5 flex flex-col gap-3">
          <p className="text-sm text-foreground-light">
            Recovery codes left: {status.recovery_codes_left}. To get new ones, turn two-step
            sign-in off and on again.
          </p>
          <Button
            type="default"
            className="self-start rounded-full"
            onClick={() => {
              setCode('')
              setIsTurningOff(true)
            }}
          >
            Turn off
          </Button>
        </div>
      )}

      {status?.enabled && isTurningOff && (
        <form onSubmit={submit(turnOff)} className="mt-5 flex max-w-sm flex-col gap-3">
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="two-step-off-code">
              A code from the app, or a recovery code
            </Label_Shadcn_>
            <Input_Shadcn_
              id="two-step-off-code"
              autoComplete="one-time-code"
              required
              autoFocus
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </div>
          <div className="flex gap-2">
            <Button
              type="danger"
              htmlType="submit"
              className="rounded-full"
              loading={turnOff.isPending}
              disabled={code.trim().length < 6}
            >
              Turn off two-step sign-in
            </Button>
            <Button
              type="default"
              htmlType="button"
              className="rounded-full"
              onClick={() => setIsTurningOff(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  )
}

const Password = () => {
  const { data: me } = useSignedInPerson()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeated, setRepeated] = useState('')
  const [error, setError] = useState<string>()

  const change = useMutation({
    mutationFn: () =>
      teamFetch('/self-hosted/password', {
        method: 'POST',
        body: JSON.stringify({ current_password: current, new_password: next }),
      }),
    onSuccess: () => {
      setCurrent('')
      setNext('')
      setRepeated('')
      toast.success('Password changed. Your other devices are signed out.')
    },
    onError: (caught: Error) => setError(caught.message),
  })

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    setError(undefined)
    if (next.length < MIN_PASSWORD_LENGTH) {
      return setError(`The new password needs at least ${MIN_PASSWORD_LENGTH} characters`)
    }
    if (next !== repeated) return setError('The two new passwords are not the same')
    if (!change.isPending) change.mutate()
  }

  return (
    <section className={cardClass} aria-labelledby="password-title">
      <h2 id="password-title" className="text-lg text-foreground">
        Password
      </h2>
      {me?.is_server_login ? (
        <p className="mt-1 text-sm text-foreground-light">
          You are signed in with the server login. Its username and password are DASHBOARD_USERNAME
          and DASHBOARD_PASSWORD in this server&apos;s settings, and are changed there. Changing
          them signs everyone out.
        </p>
      ) : (
        <form onSubmit={onSubmit} className="mt-4 flex max-w-sm flex-col gap-3">
          <input
            type="hidden"
            name="username"
            autoComplete="username"
            value={me?.email ?? ''}
            readOnly
          />
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="current-password">Current password</Label_Shadcn_>
            <Input_Shadcn_
              id="current-password"
              type="password"
              autoComplete="current-password"
              required
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="new-password">New password</Label_Shadcn_>
            <Input_Shadcn_
              id="new-password"
              type="password"
              autoComplete="new-password"
              required
              value={next}
              onChange={(event) => setNext(event.target.value)}
            />
            <p className="text-xs text-foreground-lighter">
              At least {MIN_PASSWORD_LENGTH} characters.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label_Shadcn_ htmlFor="repeated-password">New password again</Label_Shadcn_>
            <Input_Shadcn_
              id="repeated-password"
              type="password"
              autoComplete="new-password"
              required
              value={repeated}
              onChange={(event) => setRepeated(event.target.value)}
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button
            htmlType="submit"
            className="self-start rounded-full"
            loading={change.isPending}
            disabled={!current || !next || !repeated}
          >
            Change password
          </Button>
        </form>
      )}
    </section>
  )
}

/** Account > Security of a self-hosted Socket dashboard. */
export const SelfHostedSecurity = () => (
  <div className="flex flex-col gap-6 pb-16">
    <TwoStep />
    <Password />
  </div>
)

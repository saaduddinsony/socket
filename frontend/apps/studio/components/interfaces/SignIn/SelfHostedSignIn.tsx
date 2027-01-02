import { useTheme } from 'next-themes'
import { useRouter } from 'next/router'
import { FormEvent, useEffect, useState } from 'react'
import { Button, Input_Shadcn_, Label_Shadcn_ } from 'ui'

import { safeReturnTo } from '@/lib/api/self-hosted/return-to'
import { BASE_PATH } from '@/lib/constants'

/**
 * Sign-in page of a self-hosted Socket dashboard. Each person signs in with their own email
 * address and password; the login from the server's settings (DASHBOARD_USERNAME /
 * DASHBOARD_PASSWORD) is the first owner. Someone with two-step sign-in is asked for a code
 * from their authenticator app next.
 */
export const SelfHostedSignIn = () => {
  const router = useRouter()
  const { resolvedTheme } = useTheme()

  const [mounted, setMounted] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  // After the right password, when the person has two-step sign-in: proof of the first step
  const [ticket, setTicket] = useState<string>()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string>()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [companyAvailable, setCompanyAvailable] = useState(false)

  useEffect(() => setMounted(true), [])

  // Only offer the company button when a provider is set up. The email-and-password form is
  // always here, so the shared login stays reachable whatever this says.
  useEffect(() => {
    let active = true
    fetch(`${BASE_PATH}/api/self-hosted/company-sign-in/available`)
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (active && body?.available) setCompanyAvailable(true)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  // The start and callback routes send the browser back here with one neutral marker on failure.
  useEffect(() => {
    if (router.query.company_error === 'two_step') {
      setError('Your login asks for a code. Sign in with your password here, and then enter the code.')
    } else if (router.query.company_error === 'owner') {
      setError('Owners and administrators sign in with their password here. Enter yours below.')
    } else if (router.query.company_error === 'other_account') {
      setError(
        'This address belongs to a login that another company account opened before. Ask an owner of this server to let yours in on the Company sign-in page.'
      )
    } else if (router.query.company_error === 'not_allowed') {
      setError('Your company account may not sign in here. Ask an owner of this server to let you in.')
    } else if (router.query.company_error) {
      setError('Company sign-in did not complete. Try again, or use your email and password.')
    }
  }, [router.query.company_error])

  const companySignIn = () => {
    const returnTo = encodeURIComponent(safeReturnTo(router.query.returnTo))
    window.location.assign(`${BASE_PATH}/api/self-hosted/company-sign-in/start?returnTo=${returnTo}`)
  }

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isSubmitting) return

    setIsSubmitting(true)
    setError(undefined)

    try {
      const response = await fetch(`${BASE_PATH}/api/self-hosted/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ticket ? { ticket, code } : { username, password }),
      })

      const body = await response.json().catch(() => undefined)
      if (response.ok && body?.two_step) {
        setTicket(body.ticket)
        setCode('')
        setIsSubmitting(false)
        return
      }

      if (response.ok) {
        // A full page load, so everything starts again with the new session
        window.location.assign(`${BASE_PATH}${safeReturnTo(router.query.returnTo)}`)
        return
      }

      if (body?.restart) {
        setTicket(undefined)
        setPassword('')
      }
      setError(body?.error?.message ?? 'Could not sign in. Please try again.')
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    }

    setIsSubmitting(false)
  }

  const logo =
    mounted && resolvedTheme?.includes('dark')
      ? `${BASE_PATH}/img/socket-light-logo.svg`
      : `${BASE_PATH}/img/socket-dark-logo.svg`

  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-studio px-5 py-10">
      <div className="w-full max-w-[400px]">
        <img src={logo} alt="Socket" className="mb-8 h-7" />

        <div className="rounded-[24px] border border-default bg-surface-100 p-6 sm:p-8">
          <h1 className="text-2xl text-foreground">{ticket ? 'Enter your code' : 'Sign in'}</h1>
          <p className="mt-1 text-sm text-foreground-light">
            {ticket
              ? 'Open your authenticator app and type the 6-digit code for Socket. A recovery code works too.'
              : 'Use your email address and password.'}
          </p>

          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
            {ticket ? (
              <div className="flex flex-col gap-2">
                <Label_Shadcn_ htmlFor="code">Code</Label_Shadcn_>
                <Input_Shadcn_
                  id="code"
                  name="code"
                  inputMode="text"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  required
                  value={code}
                  disabled={isSubmitting}
                  onChange={(event) => setCode(event.target.value)}
                />
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <Label_Shadcn_ htmlFor="username">Email or username</Label_Shadcn_>
                  <Input_Shadcn_
                    id="username"
                    name="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoFocus
                    required
                    value={username}
                    disabled={isSubmitting}
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <Label_Shadcn_ htmlFor="password">Password</Label_Shadcn_>
                  <Input_Shadcn_
                    id="password"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    disabled={isSubmitting}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </div>
              </>
            )}

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            <Button
              block
              htmlType="submit"
              size="large"
              className="mt-2 rounded-full"
              loading={isSubmitting}
              disabled={isSubmitting}
            >
              {ticket ? 'Continue' : 'Sign in'}
            </Button>

            {ticket && (
              <button
                type="button"
                className="text-sm text-foreground-light underline hover:text-foreground"
                onClick={() => {
                  setTicket(undefined)
                  setPassword('')
                  setError(undefined)
                }}
              >
                Back to sign in
              </button>
            )}
          </form>

          {!ticket && companyAvailable && (
            <div className="mt-6">
              <div className="flex items-center gap-3">
                <span className="h-px flex-1 bg-border" />
                <span className="text-xs text-foreground-lighter">or</span>
                <span className="h-px flex-1 bg-border" />
              </div>
              <Button
                block
                type="default"
                htmlType="button"
                size="large"
                className="mt-4 rounded-full"
                disabled={isSubmitting}
                onClick={companySignIn}
              >
                Sign in with your company
              </Button>
            </div>
          )}
        </div>

        <p className="mt-6 text-center text-xs text-foreground-lighter">
          Forgot your password? An owner or administrator of your organization can send you a link
          to set a new one. The first owner signs in with DASHBOARD_USERNAME and DASHBOARD_PASSWORD
          from this server&apos;s settings.
        </p>
      </div>
    </div>
  )
}

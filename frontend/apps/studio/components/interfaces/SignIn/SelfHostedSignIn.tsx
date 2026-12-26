import { useTheme } from 'next-themes'
import { useRouter } from 'next/router'
import { FormEvent, useEffect, useState } from 'react'
import { Button, Input_Shadcn_, Label_Shadcn_ } from 'ui'

import { safeReturnTo } from '@/lib/api/self-hosted/return-to'
import { BASE_PATH } from '@/lib/constants'

/**
 * Sign-in page of a self-hosted Socket dashboard. It checks the dashboard username and password
 * of this server (DASHBOARD_USERNAME / DASHBOARD_PASSWORD) and starts a session.
 */
export const SelfHostedSignIn = () => {
  const router = useRouter()
  const { resolvedTheme } = useTheme()

  const [mounted, setMounted] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string>()
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => setMounted(true), [])

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isSubmitting) return

    setIsSubmitting(true)
    setError(undefined)

    try {
      const response = await fetch(`${BASE_PATH}/api/self-hosted/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })

      if (response.ok) {
        // A full page load, so everything starts again with the new session
        window.location.assign(`${BASE_PATH}${safeReturnTo(router.query.returnTo)}`)
        return
      }

      const body = await response.json().catch(() => undefined)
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
          <h1 className="text-2xl text-foreground">Sign in</h1>
          <p className="mt-1 text-sm text-foreground-light">
            Use the dashboard username and password of this server.
          </p>

          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
            <div className="flex flex-col gap-2">
              <Label_Shadcn_ htmlFor="username">Username</Label_Shadcn_>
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
              Sign in
            </Button>
          </form>
        </div>

        <p className="mt-6 text-center text-xs text-foreground-lighter">
          The login is set with DASHBOARD_USERNAME and DASHBOARD_PASSWORD on this server.
        </p>
      </div>
    </div>
  )
}

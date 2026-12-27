import { useQuery } from '@tanstack/react-query'
import { useTheme } from 'next-themes'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { FormEvent, useEffect, useState } from 'react'
import { Button, Input_Shadcn_, Label_Shadcn_ } from 'ui'

import { teamFetch } from '@/data/self-hosted-team/team'
import { MIN_PASSWORD_LENGTH } from '@/lib/api/self-hosted/team/password-rules'
import { BASE_PATH } from '@/lib/constants'

type InvitationInfo = {
  token_does_not_exist?: boolean
  expired_token?: boolean
  organization_name?: string
  organization_slug?: string
  role_name?: string
  invited_email?: string
  resets_password?: boolean
  has_login?: boolean
  signed_in_as_invited?: boolean
  signed_in_as?: string | null
}

/**
 * The page behind an invitation link of a self-hosted Socket dashboard. Someone new chooses a
 * password and gets a login. Someone who has a login joins with it. A reset link sets a new
 * password. No email is involved: whoever made the link passes it on.
 */
export const SelfHostedJoin = () => {
  const router = useRouter()
  const { resolvedTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])

  const slug = typeof router.query.slug === 'string' ? router.query.slug : undefined
  const token = typeof router.query.token === 'string' ? router.query.token : undefined
  const route = `/platform/organizations/${slug}/members/invitations/${token}`

  const {
    data: invitation,
    error: loadError,
    isPending,
  } = useQuery<InvitationInfo>({
    queryKey: ['self-hosted', 'invitation', slug, token],
    queryFn: () => teamFetch(route),
    enabled: router.isReady && !!slug && !!token,
    retry: false,
  })

  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [password, setPassword] = useState('')
  const [repeated, setRepeated] = useState('')
  const [error, setError] = useState<string>()
  const [isSubmitting, setIsSubmitting] = useState(false)

  const needsPassword = !!invitation && (!invitation.has_login || !!invitation.resets_password)

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isSubmitting) return
    setError(undefined)

    if (needsPassword) {
      if (password.length < MIN_PASSWORD_LENGTH) {
        return setError(`The password needs at least ${MIN_PASSWORD_LENGTH} characters`)
      }
      if (password !== repeated) return setError('The two passwords are not the same')
    }

    setIsSubmitting(true)
    try {
      const result = await teamFetch<{ organization_slug: string }>(route, {
        method: 'POST',
        body: JSON.stringify(
          needsPassword ? { password, first_name: firstName, last_name: lastName } : {}
        ),
      })
      // A full page load, so everything starts again with the new session
      window.location.assign(`${BASE_PATH}/org/${result.organization_slug}`)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not use this link')
      setIsSubmitting(false)
    }
  }

  const logo =
    mounted && resolvedTheme?.includes('dark')
      ? `${BASE_PATH}/img/socket-light-logo.svg`
      : `${BASE_PATH}/img/socket-dark-logo.svg`

  const isMissing = router.isReady && (!slug || !token)
  const isInvalid = isMissing || !!loadError || invitation?.token_does_not_exist
  const isExpired = invitation?.expired_token
  const returnTo = `/join?slug=${slug}&token=${token}`

  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center bg-studio px-5 py-10">
      <div className="w-full max-w-[400px]">
        <img src={logo} alt="Socket" className="mb-8 h-7" />

        <div className="rounded-[24px] border border-default bg-surface-100 p-6 sm:p-8">
          {isInvalid || isExpired ? (
            <>
              <h1 className="text-2xl text-foreground">
                {isExpired ? 'This link has run out' : 'This link is not valid'}
              </h1>
              <p className="mt-2 text-sm text-foreground-light">
                {loadError instanceof Error && !isMissing
                  ? loadError.message
                  : 'A link works once and for a limited time. Ask the person who sent it for a new one.'}
              </p>
              <Button asChild block type="default" size="large" className="mt-6 rounded-full">
                <Link href="/sign-in">Go to sign in</Link>
              </Button>
            </>
          ) : isPending || !invitation ? (
            <p className="text-sm text-foreground-light">Reading the link…</p>
          ) : invitation.has_login &&
            !invitation.resets_password &&
            !invitation.signed_in_as_invited ? (
            <>
              <h1 className="text-2xl text-foreground">Join {invitation.organization_name}</h1>
              <p className="mt-2 text-sm text-foreground-light">
                This invitation is for {invitation.invited_email}, who already has a login here.
                {invitation.signed_in_as
                  ? ` You are signed in as ${invitation.signed_in_as}. Sign out, then sign in as ${invitation.invited_email} and open the link again.`
                  : ' Sign in with it to join as ' + invitation.role_name + '.'}
              </p>
              <Button asChild block size="large" className="mt-6 rounded-full">
                <Link href={`/sign-in?returnTo=${encodeURIComponent(returnTo)}`}>Sign in</Link>
              </Button>
            </>
          ) : (
            <>
              <h1 className="text-2xl text-foreground">
                {invitation.resets_password
                  ? 'Set a new password'
                  : `Join ${invitation.organization_name}`}
              </h1>
              <p className="mt-2 text-sm text-foreground-light">
                {invitation.resets_password
                  ? `For ${invitation.invited_email}. Two-step sign-in is turned off by this and can be turned on again afterwards.`
                  : `You are invited as ${invitation.role_name}. You will sign in with ${invitation.invited_email}.`}
              </p>

              <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
                {needsPassword && !invitation.resets_password && (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-2">
                      <Label_Shadcn_ htmlFor="first_name">First name</Label_Shadcn_>
                      <Input_Shadcn_
                        id="first_name"
                        name="first_name"
                        autoComplete="given-name"
                        value={firstName}
                        disabled={isSubmitting}
                        onChange={(event) => setFirstName(event.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label_Shadcn_ htmlFor="last_name">Last name</Label_Shadcn_>
                      <Input_Shadcn_
                        id="last_name"
                        name="last_name"
                        autoComplete="family-name"
                        value={lastName}
                        disabled={isSubmitting}
                        onChange={(event) => setLastName(event.target.value)}
                      />
                    </div>
                  </div>
                )}

                {needsPassword && (
                  <>
                    {/* Lets a password manager store the login under the right name */}
                    <input
                      type="hidden"
                      name="username"
                      autoComplete="username"
                      value={invitation.invited_email ?? ''}
                      readOnly
                    />
                    <div className="flex flex-col gap-2">
                      <Label_Shadcn_ htmlFor="password">Choose a password</Label_Shadcn_>
                      <Input_Shadcn_
                        id="password"
                        name="password"
                        type="password"
                        autoComplete="new-password"
                        required
                        value={password}
                        disabled={isSubmitting}
                        onChange={(event) => setPassword(event.target.value)}
                      />
                      <p className="text-xs text-foreground-lighter">
                        At least {MIN_PASSWORD_LENGTH} characters.
                      </p>
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label_Shadcn_ htmlFor="repeated">Type it again</Label_Shadcn_>
                      <Input_Shadcn_
                        id="repeated"
                        name="repeated"
                        type="password"
                        autoComplete="new-password"
                        required
                        value={repeated}
                        disabled={isSubmitting}
                        onChange={(event) => setRepeated(event.target.value)}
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
                  {invitation.resets_password ? 'Save and sign in' : 'Join'}
                </Button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

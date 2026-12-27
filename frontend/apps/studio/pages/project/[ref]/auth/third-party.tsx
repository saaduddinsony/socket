import { useRouter } from 'next/router'
import { useEffect } from 'react'

// Socket has no service that checks sign-in tokens of another provider (Clerk, Firebase,
// Auth0, Cognito, WorkOS) yet. The page used to keep a provider in the memory of the
// dashboard only, so nothing ever used it. Until it works it leads to the providers list.
export default function RedirectToAuthProviders() {
  const router = useRouter()
  const ref = router.query.ref as string
  useEffect(() => {
    if (ref) router.replace(`/project/${ref}/auth/providers`)
  }, [ref, router])
  return null
}

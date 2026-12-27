import { useRouter } from 'next/router'
import { useEffect } from 'react'

/** Supabase's name for this page. In Socket it lives next to the logs. */
export default function RedirectToLogDestinations() {
  const router = useRouter()
  const ref = router.query.ref as string
  useEffect(() => {
    if (ref) router.replace(`/project/${ref}/logs/destinations`)
  }, [ref, router])
  return null
}

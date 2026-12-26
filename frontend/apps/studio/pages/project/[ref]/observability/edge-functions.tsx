import { useRouter } from 'next/router'
import { useEffect } from 'react'

/** Socket does not run Edge Functions yet, so there is nothing to show. */
export default function RedirectToObservability() {
  const router = useRouter()
  const ref = router.query.ref as string
  useEffect(() => {
    if (ref) router.replace(`/project/${ref}/observability`)
  }, [ref, router])
  return null
}

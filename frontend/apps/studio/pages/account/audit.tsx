import { useRouter } from 'next/router'
import { useEffect } from 'react'

// Socket does not record what is done in the dashboard yet, so there is no audit log to
// show. The page used to list two made-up entries. Until a real log exists it leads to
// the account preferences.
export default function RedirectToAccountPreferences() {
  const router = useRouter()
  useEffect(() => {
    router.replace('/account/me')
  }, [router])
  return null
}

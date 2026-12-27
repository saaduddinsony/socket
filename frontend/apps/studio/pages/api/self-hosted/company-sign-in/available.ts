import { NextApiRequest, NextApiResponse } from 'next'

import { readCompanySignIn } from '@/lib/api/self-hosted/dashboard-signin/store'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Whether a company sign-in is set up, so the sign-in page can offer the button. Public, because
 * it is shown before anyone signs in; it tells only that a provider is set, never anything about
 * it. The shared username and password keep working whatever this says.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }
  return res.status(200).json({ available: !!readCompanySignIn().provider })
}

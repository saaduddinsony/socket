import { NextApiRequest, NextApiResponse } from 'next'

import { isDashboardAuthEnabled } from '@/lib/api/self-hosted/dashboard-auth'
import { IS_PLATFORM } from '@/lib/constants'

/**
 * Kong asks this before it sends dashboard traffic to Studio (volumes/api/kong.yml). Kong no longer
 * asks for the dashboard login itself, so it must only serve a Studio that does: one with the
 * sign-in page, and with a dashboard login configured. Anything but a 200 keeps the route closed.
 */
export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  if (!isDashboardAuthEnabled()) {
    return res.status(503).json({
      sign_in: false,
      error: {
        message:
          'Set DASHBOARD_USERNAME and DASHBOARD_PASSWORD on the Studio service to open the dashboard',
      },
    })
  }

  return res.status(200).json({ sign_in: true })
}

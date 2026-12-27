import { NextApiRequest, NextApiResponse } from 'next'

import {
  clearServerLocation,
  parseLocationInput,
  resolveServerLocation,
  saveServerLocation,
} from '@/lib/api/self-hosted/server-location-store'
import { IS_PLATFORM } from '@/lib/constants'
import { PROJECT_ENDPOINT } from '@/lib/constants/api'

/**
 * Where this server is, as shown on the globe.
 * GET: the place in use and where it came from. PUT `{ name, latitude, longitude }`: set it
 * from the dashboard. DELETE: forget the dashboard's place, back to the environment settings.
 * Signed-in dashboard users only: proxy.ts checks the session before this runs.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  res.setHeader('Cache-Control', 'no-store')

  try {
    if (req.method === 'GET') {
      return res.status(200).json(await resolveServerLocation(process.env, { hostname: PROJECT_ENDPOINT }))
    }
    if (req.method === 'PUT') {
      const input = parseLocationInput(req.body)
      if (typeof input === 'string') {
        return res.status(400).json({ message: input, error: { message: input } })
      }
      await saveServerLocation(input)
      return res.status(200).json(await resolveServerLocation(process.env, { hostname: PROJECT_ENDPOINT }))
    }
    if (req.method === 'DELETE') {
      await clearServerLocation()
      return res.status(200).json(await resolveServerLocation(process.env, { hostname: PROJECT_ENDPOINT }))
    }
    res.setHeader('Allow', ['GET', 'PUT', 'DELETE'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Something went wrong'
    return res.status(500).json({ message, error: { message } })
  }
}

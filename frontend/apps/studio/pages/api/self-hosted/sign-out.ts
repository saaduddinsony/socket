import { NextApiRequest, NextApiResponse } from 'next'

import { sessionCookie } from './sign-in'
import { IS_PLATFORM } from '@/lib/constants'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  res.setHeader('Set-Cookie', sessionCookie(req, '', 0))
  return res.status(200).json({ success: true })
}

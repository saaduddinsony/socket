import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { fail } from '@/lib/api/self-hosted/contract/caller'
import { receiveStripeEvent } from '@/lib/api/self-hosted/integrations/stripe'

/**
 * Where Stripe sends what changed: /socket/v1/stripe/webhook for the first project and
 * /projects/<id>/socket/v1/stripe/webhook for the others.
 *
 * Reached without the dashboard login. The caller is known by Stripe's signature over the
 * exact bytes of the message, so the body must not be parsed before it is checked.
 */
export const config = { api: { bodyParser: false } }

/** Stripe's messages are a few KB. Nobody else gets to fill the memory. */
const MAX_BYTES = 2 * 1024 * 1024

async function readBody(req: NextApiRequest): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BYTES) return null
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return fail(res, 405, `Method ${req.method} Not Allowed`)
  }
  const body = await readBody(req)
  if (!body) return fail(res, 413, 'The message is too large')

  const signature = req.headers['stripe-signature']
  const { status, message } = await receiveStripeEvent(
    body,
    typeof signature === 'string' ? signature : undefined
  )
  return status === 200 ? res.status(200).json({ received: true }) : fail(res, status, message)
}

// Whether a message really comes from Stripe: its signature, checked before anything else
// is looked at. https://docs.stripe.com/webhooks#verify-manually

import crypto from 'node:crypto'

/** Stripe signs the time too, so that a message caught on its way cannot be sent again later. */
const TOLERANCE_SECONDS = 300

export function isSignedByStripe(
  payload: Buffer,
  header: string | undefined,
  secret: string,
  now = Date.now()
): boolean {
  if (!header || !secret) return false
  let time = ''
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (name === 't') time = value
    // More than one while the signing secret is being replaced
    if (name === 'v1') signatures.push(value)
  }
  if (!/^\d{1,12}$/.test(time) || signatures.length === 0) return false
  if (Math.abs(now / 1000 - Number(time)) > TOLERANCE_SECONDS) return false

  const expected = crypto.createHmac('sha256', secret).update(`${time}.`).update(payload).digest()
  return signatures.some((signature) => {
    if (!/^[0-9a-f]{64}$/i.test(signature)) return false
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), expected)
  })
}

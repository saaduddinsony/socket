// Applies one message of Stripe to the copy.
//
// The engine alone saves what the message holds and compares the second it was made with the
// second of the row. Stripe often makes two messages about one object in the same second (a
// payment that starts and succeeds), and sends them in any order: the engine then drops the
// newer one until the next full copy. So the message is only a sign that something changed.
// The object is read from Stripe as it is now, one message per object at a time.

import type { StripeSync } from 'stripe-experiment-sync'

type StripeEvent = Parameters<StripeSync['webhook']['processEvent']>[0]
type Engine = Pick<
  StripeSync,
  'webhook' | 'config' | 'resourceRegistry' | 'getSupportedSyncObjects'
>

/** Has the engine read every object again for a message. Once per engine. */
export function readObjectsAgain(engine: Engine) {
  engine.config.revalidateObjectsViaStripeApi =
    engine.getSupportedSyncObjects() as StripeSync['config']['revalidateObjectsViaStripeApi']
  // "Final" would skip the reading, but a charge that succeeded can still be refunded
  for (const resource of Object.values(engine.resourceRegistry)) resource.isFinalState = undefined
}

const turns = new Map<string, Promise<unknown>>()

/** One at a time per key, in the order they came */
async function inTurn(key: string, work: () => Promise<void>): Promise<void> {
  const before = turns.get(key) ?? Promise.resolve()
  const mine = before.catch(() => {}).then(work)
  turns.set(key, mine)
  try {
    await mine
  } finally {
    if (turns.get(key) === mine) turns.delete(key)
  }
}

/** The object was deleted since. Stripe sends a message about that too. */
function isGone(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'resource_missing'
}

export async function applyStripeEvent(ref: string, engine: Engine, event: StripeEvent) {
  const object = event.data?.object as { id?: string } | undefined
  await inTurn(`${ref} ${object?.id ?? event.id}`, async () => {
    // The time of the row is the time it was read, not the time of the message
    const webhook = Object.create(engine.webhook) as StripeSync['webhook']
    webhook.getSyncTimestamp = () => new Date().toISOString()
    try {
      await webhook.processEvent(event)
    } catch (error) {
      if (!isGone(error)) throw error
    }
  })
}

import { beforeEach, describe, expect, it } from 'vitest'

import { applyStripeEvent, readObjectsAgain } from './events'

type Row = { id: string; status: string }

/** The engine's own rules, in short: reads again when told to, and drops what is not newer */
function engineWith(stripe: Map<string, Row>) {
  const saved = new Map<string, Row & { at: string }>()
  const config: { revalidateObjectsViaStripeApi?: string[] } = {}
  const resourceRegistry: Record<string, { isFinalState?: (row: Row) => boolean }> = {
    payment_intent: { isFinalState: (row) => row.status === 'succeeded' },
  }
  const webhook = {
    getSyncTimestamp: (event: { created: number }) => new Date(event.created * 1000).toISOString(),
    async processEvent(event: { created: number; data: { object: Row } }) {
      let row = event.data.object
      const again = config.revalidateObjectsViaStripeApi?.includes('payment_intent')
      if (again && !resourceRegistry.payment_intent.isFinalState?.(row)) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        const now = stripe.get(row.id)
        if (!now) throw Object.assign(new Error('No such payment'), { code: 'resource_missing' })
        row = { ...now }
      }
      const at = this.getSyncTimestamp(event)
      const before = saved.get(row.id)
      if (!before || before.at < at) saved.set(row.id, { ...row, at })
    },
  }
  const engine = {
    webhook,
    config,
    resourceRegistry,
    getSupportedSyncObjects: () => ['payment_intent'],
  }
  return { engine: engine as never, saved }
}

const message = (status: string, created = 1_800_000_000) =>
  ({ id: `evt_${status}`, created, data: { object: { id: 'pi_1', status } } }) as never

describe('messages from Stripe', () => {
  let stripe: Map<string, Row>
  beforeEach(() => {
    stripe = new Map([['pi_1', { id: 'pi_1', status: 'succeeded' }]])
  })

  it('ends with what Stripe has when two messages of one second come in the wrong order', async () => {
    const { engine, saved } = engineWith(stripe)
    readObjectsAgain(engine)
    await Promise.all([
      applyStripeEvent('one', engine, message('succeeded')),
      applyStripeEvent('one', engine, message('processing')),
    ])
    expect(saved.get('pi_1')?.status).toBe('succeeded')
  })

  it('does not take an old message at its word, even one the engine calls final', async () => {
    const { engine, saved } = engineWith(stripe)
    readObjectsAgain(engine)
    stripe.set('pi_1', { id: 'pi_1', status: 'refunded' })
    await applyStripeEvent('one', engine, message('succeeded'))
    expect(saved.get('pi_1')?.status).toBe('refunded')
  })

  it('takes an object that is gone as done, and passes on any other trouble', async () => {
    const { engine, saved } = engineWith(stripe)
    readObjectsAgain(engine)
    stripe.clear()
    await applyStripeEvent('one', engine, message('processing'))
    expect(saved.size).toBe(0)

    const broken = { webhook: { processEvent: () => Promise.reject(new Error('no database')) } }
    await expect(applyStripeEvent('one', broken as never, message('processing'))).rejects.toThrow(
      'no database'
    )
  })
})

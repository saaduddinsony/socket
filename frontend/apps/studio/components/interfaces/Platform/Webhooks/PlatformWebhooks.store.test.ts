import { describe, expect, it } from 'vitest'

import { WEBHOOK_FIXTURES } from './PlatformWebhooks.fixtures'
import { filterWebhookDeliveries, filterWebhookEndpoints } from './PlatformWebhooks.store'
import type { WebhookEndpoint } from './PlatformWebhooks.types'

const createEndpoint = (overrides?: Partial<WebhookEndpoint>): WebhookEndpoint => ({
  id: '3c9b7e21-8d54-4f63-b2a1-6e7d8c9f0a12',
  name: 'Billing events',
  url: 'https://hooks.example.com/billing',
  description: 'Invoices and receipts',
  enabled: true,
  eventTypes: ['project.updated'],
  customHeaders: [],
  createdBy: 'user@supabase.io',
  createdAt: '2026-03-16T00:00:00.000Z',
  ...overrides,
})

describe('PlatformWebhooks.store', () => {
  it('filters endpoints by name, url, and description', () => {
    const endpoints = [
      createEndpoint(),
      createEndpoint({
        id: '1a4e8c73-5b29-44af-8c62-9f1d2b3c4d5e',
        name: '',
        url: 'https://hooks.example.com/slack',
        description: 'Operational alerts',
      }),
    ]

    expect(filterWebhookEndpoints(endpoints, 'billing')).toEqual([endpoints[0]])
    expect(filterWebhookEndpoints(endpoints, 'slack')).toEqual([endpoints[1]])
    expect(filterWebhookEndpoints(endpoints, 'alerts')).toEqual([endpoints[1]])
  })

  it('shows the deliveries of one endpoint, the latest attempt first', () => {
    const { endpoints, deliveries } = WEBHOOK_FIXTURES.project
    const retried = deliveries.map((delivery) =>
      delivery.id === 'project-delivery-2'
        ? { ...delivery, attemptAt: '2026-03-17T02:15:00.000Z' }
        : delivery
    )

    const shown = filterWebhookDeliveries(retried, endpoints[0].id, '')
    expect(shown).toHaveLength(8)
    expect(shown.map((delivery) => delivery.id).slice(0, 3)).toEqual([
      'project-delivery-2',
      'project-delivery-1',
      'project-delivery-3',
    ])
    expect(filterWebhookDeliveries(retried, 'another-endpoint', '')).toEqual([])
  })

  it('finds deliveries by event, status and response code', () => {
    const { endpoints, deliveries } = WEBHOOK_FIXTURES.project
    const find = (search: string) =>
      filterWebhookDeliveries(deliveries, endpoints[0].id, search).map((delivery) => delivery.id)
    expect(find('branch_created')).toEqual(['project-delivery-4'])
    expect(find('429')).toEqual(['project-delivery-2'])
    expect(find('pending')).toEqual(['project-delivery-5'])
  })
})

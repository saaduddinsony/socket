export type WebhookScope = 'organization' | 'project'

export type WebhookDeliveryStatus = 'pending' | 'success' | 'failure' | 'skipped'

export interface WebhookHeader {
  id: string
  key: string
  value: string
}

export interface WebhookEndpoint {
  id: string
  name: string
  url: string
  description: string
  enabled: boolean
  /** Why Socket turned the endpoint off by itself */
  disabledReason?: string | null
  eventTypes: string[]
  customHeaders: WebhookHeader[]
  createdBy: string
  createdAt: string
}

export interface WebhookDelivery {
  id: string
  endpointId: string
  eventType: string
  status: WebhookDeliveryStatus
  /** The same for every endpoint an event went to: the `webhook-id` header */
  eventId?: string
  attempts?: number
  responseCode?: number
  responseBody?: string
  error?: string
  /** The body, exactly as it was sent */
  payload?: string
  createdAt?: string
  attemptAt: string
  /** When a message that failed is sent again */
  nextAttemptAt?: string
}

export interface WebhookFixture {
  eventTypes: string[]
  endpoints: WebhookEndpoint[]
  deliveries: WebhookDelivery[]
}

export interface UpsertWebhookEndpointInput {
  name: string
  url: string
  description: string
  enabled: boolean
  eventTypes: string[]
  customHeaders: Array<Pick<WebhookHeader, 'key' | 'value'>>
}

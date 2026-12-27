// Telling endpoints what happened.
//
// An event is written down first, one row for each endpoint that asked for it, and sent
// after that. So nothing is lost when Studio restarts, and the page shows what happened to
// each message. Whoever is on the other side can get a message twice (an answer can get
// lost); `webhook-id` is the same then.

import crypto from 'node:crypto'

import {
  EVENT_TYPES,
  eventBody,
  isProjectScopeEvent,
  signMessage,
  TEST_EVENT,
  type WebhookEventType,
} from './events'
import { sendMessage, type SendResult } from './send'
import {
  openHeaders,
  openSigningSecret,
  queueFor,
  webhookQuery,
  type SealedFor,
  type WebhookOwner,
} from './store'

const MINUTE = 60
/** Seconds to wait after the first, second, ... failed attempt. After the last one it is over. */
export const RETRY_AFTER = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 8 * 60 * MINUTE]
const AT_ONCE = 8
/** Longer than an attempt can take, so a message is only picked up again when its sender died */
const LOCK_SECONDS = 60
const KEEP_DAYS = 30

const shared = globalThis as unknown as {
  __socketWebhookSender?: { running: boolean; again: boolean; clearedAt: number }
}
const sender = (shared.__socketWebhookSender ??= { running: false, again: false, clearedAt: 0 })

const newEventId = () => `msg_${crypto.randomBytes(16).toString('hex')}`

export type PlatformEvent = {
  type: WebhookEventType
  data: Record<string, unknown>
  /** The organizations it happened in. More than one when a project moves between two. */
  organizationIds: (number | string | null | undefined)[]
  /** The internal ID of the project it is about */
  projectRef?: string
}

/**
 * Writes an event down for everyone who asked for it and starts sending. Never throws: what
 * the event is about has already happened, and a webhook must not turn it into an error.
 */
export async function emitPlatformEvent(event: PlatformEvent): Promise<void> {
  try {
    const organizations = [
      ...new Set(event.organizationIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)),
    ]
    const rows = await webhookQuery<{ id: string }>({
      query: `
        INSERT INTO _socket_metadata.platform_webhook_deliveries
          (endpoint_id, event_id, event_type, payload)
        SELECT e.id, $1, $2, $3
        FROM _socket_metadata.platform_webhook_endpoints e
        WHERE e.enabled
          AND (e.event_types @> ARRAY['*'] OR e.event_types @> ARRAY[$2::text])
          AND (
            (e.organization_id = ANY($4::integer[]) AND $6::boolean)
            OR (e.project_ref = $5::text AND $7::boolean)
          )
        RETURNING id
      `,
      parameters: [
        newEventId(),
        event.type,
        eventBody(event.type, event.data),
        organizations,
        event.projectRef ?? null,
        (EVENT_TYPES.organization as readonly string[]).includes(event.type),
        isProjectScopeEvent(event.type),
      ],
    })
    if (rows.length > 0) void deliverDueMessages()
  } catch (error) {
    console.error(`Could not queue the webhooks for ${event.type}:`, error)
  }
}

/** Sends a message with made-up content to one endpoint, so its owner can see that it works. */
export async function sendTestEvent(owner: WebhookOwner, endpointId: unknown): Promise<string> {
  const id = await queueFor(owner, endpointId, {
    id: newEventId(),
    type: TEST_EVENT,
    body: eventBody(TEST_EVENT, { message: 'This is a test message from Socket.' }),
  })
  void deliverDueMessages()
  return id
}

type DueMessage = Omit<SealedFor, 'id'> & {
  id: string
  event_id: string
  payload: string
  attempts: number
  endpoint_id: string
  enabled: boolean
  secret: string
  custom_headers: string | null
}

/** Takes messages that are due, so that nobody else sends them at the same time. */
const claimDue = () =>
  webhookQuery<DueMessage>({
    query: `
      UPDATE _socket_metadata.platform_webhook_deliveries d
      SET locked_until = now() + make_interval(secs => ${LOCK_SECONDS}),
          attempts = d.attempts + CASE WHEN e.enabled THEN 1 ELSE 0 END,
          attempted_at = CASE WHEN e.enabled THEN now() ELSE d.attempted_at END
      FROM (
        SELECT id FROM _socket_metadata.platform_webhook_deliveries
        WHERE status = 'pending' AND next_attempt_at <= now()
          AND (locked_until IS NULL OR locked_until < now())
        ORDER BY next_attempt_at, created_at
        LIMIT ${AT_ONCE}
        FOR UPDATE SKIP LOCKED
      ) due, _socket_metadata.platform_webhook_endpoints e
      WHERE d.id = due.id AND e.id = d.endpoint_id
      RETURNING d.id, d.event_id, d.payload, d.attempts, e.id AS endpoint_id, e.enabled, e.url,
                e.secret, e.custom_headers, e.organization_id, e.project_ref, e.event_types
    `,
  })

/** What to write down after an attempt. */
export function outcome(attempts: number, result: SendResult) {
  if (result.ok) return { status: 'success' as const, retryIn: null }
  // "Gone" is how an endpoint says that it wants no more messages, ever
  if (result.status === 410) return { status: 'failure' as const, retryIn: null, turnOff: true }
  const retryIn = RETRY_AFTER[attempts - 1]
  return retryIn === undefined
    ? { status: 'failure' as const, retryIn: null }
    : { status: 'pending' as const, retryIn }
}

async function attempt(message: DueMessage): Promise<void> {
  const save = (
    status: string,
    { retryIn = null, result }: { retryIn?: number | null; result?: SendResult }
  ) =>
    webhookQuery({
      query: `
        UPDATE _socket_metadata.platform_webhook_deliveries
        SET status = $2, locked_until = NULL, response_code = $3, response_body = $4, error = $5,
            next_attempt_at = now() + make_interval(secs => $6::integer)
        WHERE id = $1::uuid
      `,
      parameters: [
        message.id,
        status,
        result?.status ?? null,
        result?.body ?? null,
        result?.error ?? null,
        retryIn,
      ],
    })

  if (!message.enabled) {
    await save('skipped', { result: { ok: false, error: 'The endpoint was turned off' } })
    return
  }

  const endpoint = { ...message, id: message.endpoint_id }
  const secret = openSigningSecret(endpoint)
  if (!secret) {
    const error =
      'The signing secret cannot be read: the key it was saved with is gone, or the endpoint was changed in the database. Regenerate the secret.'
    await save('failure', { result: { ok: false, error } })
    return
  }

  const timestamp = Math.floor(Date.now() / 1000)
  const result = await sendMessage({
    url: message.url,
    body: message.payload,
    headers: {
      'user-agent': 'Socket-Webhooks/1.0',
      ...Object.fromEntries(
        openHeaders(endpoint).map((header) => [header.key.toLowerCase(), header.value])
      ),
      'webhook-id': message.event_id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': signMessage(secret, message.event_id, timestamp, message.payload),
    },
  }).catch((error): SendResult => ({
    ok: false,
    error: error instanceof Error ? error.message : 'The message could not be sent',
  }))

  const { status, retryIn, turnOff } = outcome(Number(message.attempts), result)
  await save(status, { retryIn, result })
  if (turnOff) {
    await webhookQuery({
      query: `
        UPDATE _socket_metadata.platform_webhook_endpoints
        SET enabled = FALSE, updated_at = now(),
            disabled_reason = 'The endpoint answered 410 Gone, which asks to stop sending.'
        WHERE id = $1::uuid
      `,
      parameters: [message.endpoint_id],
    })
  }
}

/** Sends everything that is due. One run at a time; a call during a run makes it look again. */
export async function deliverDueMessages(): Promise<void> {
  if (sender.running) {
    sender.again = true
    return
  }
  sender.running = true
  try {
    do {
      sender.again = false
      for (;;) {
        const due = await claimDue()
        if (due.length === 0) break
        await Promise.all(
          due.map((message) =>
            attempt(message).catch((error) =>
              console.error('Could not save the result of a webhook:', error)
            )
          )
        )
      }
    } while (sender.again)
  } catch (error) {
    console.error('Could not send the webhooks that are due:', error)
  } finally {
    sender.running = false
  }
}

/** Called by the scheduler every minute: retries, and once an hour the old rows go. */
export async function runWebhooksIfDue(now = Date.now()): Promise<void> {
  await deliverDueMessages()
  if (now - sender.clearedAt < 60 * 60 * 1000) return
  sender.clearedAt = now
  await webhookQuery({
    query: `
      DELETE FROM _socket_metadata.platform_webhook_deliveries
      WHERE status <> 'pending' AND created_at < now() - interval '${KEEP_DAYS} days'
    `,
  })
}

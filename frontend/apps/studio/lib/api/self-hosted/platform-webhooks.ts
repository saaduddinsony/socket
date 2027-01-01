// Platform webhooks: Socket tells an outside address when something happens on the
// server, such as a project being created, a backup failing or a new version coming out.
//
// An endpoint belongs to an organization (it hears about every project of it) or to one
// project. An event becomes one delivery per endpoint that listens for it. Deliveries are
// sent by the scheduler, tried again with growing pauses, and kept for a while so the page
// can show what was sent and what came back.

import crypto from 'node:crypto'

import {
  newSigningSecret,
  sendWebhook,
  validateWebhookHeaders,
  validateWebhookUrl,
  WebhookAddressError,
} from './outbound/webhook-sender'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'

function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export class WebhookInputError extends Error {}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Every event Socket sends, with what it means. The page lists these. */
export const PLATFORM_EVENTS = {
  'project.created': 'A project was created',
  'project.updated': 'A project was renamed or its ID changed',
  'project.paused': 'A project was paused',
  'project.resumed': 'A project was resumed',
  'project.deleted': 'A project was deleted',
  'project.transferred': 'A project moved to another organization',
  'project.copied': 'A copy of a project was finished',
  'project.copy_failed': 'A copy of a project failed',
  'backup.completed': 'A backup was made',
  'backup.failed': 'A backup failed',
  'domain.added': 'A custom domain was added',
  'domain.removed': 'A custom domain was removed',
  'update.available': 'A new version of Socket is available',
  'organization.updated': 'The organization was renamed',
  'organization.member_invited': 'Someone was invited to the organization',
  'organization.member_removed': 'A member was removed from the organization',
  'webhook.test': 'A test sent from the dashboard',
} as const

export type PlatformEventType = keyof typeof PLATFORM_EVENTS
export type WebhookScope = 'organization' | 'project'

/** Events about the whole server or organization, which a project's endpoint never gets. */
const ORGANIZATION_ONLY: PlatformEventType[] = [
  'update.available',
  'organization.updated',
  'organization.member_invited',
  'organization.member_removed',
]

export function eventTypesFor(scope: WebhookScope): PlatformEventType[] {
  const all = Object.keys(PLATFORM_EVENTS) as PlatformEventType[]
  const listed = all.filter((type) => type !== 'webhook.test')
  return scope === 'organization'
    ? listed
    : listed.filter((type) => !ORGANIZATION_ONLY.includes(type))
}

/** Minutes to wait before the 2nd, 3rd, ... attempt. After the last one a delivery has failed. */
export const RETRY_AFTER_MINUTES = [1, 5, 30, 120]
export const MAX_ATTEMPTS = RETRY_AFTER_MINUTES.length + 1
export const MAX_ENDPOINTS = 20
const KEEP_DELIVERIES_DAYS = 14
const SEND_PER_TICK = 25

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

let isTableReady = false

async function ensureTables() {
  if (isTableReady) return
  const { error } = await executeQuery({
    query: `
      CREATE TABLE IF NOT EXISTS _socket_metadata.webhook_endpoints (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scope text NOT NULL CHECK (scope IN ('organization', 'project')),
        organization_id bigint,
        project_ref text,
        name text NOT NULL DEFAULT '',
        url text NOT NULL,
        description text NOT NULL DEFAULT '',
        enabled boolean NOT NULL DEFAULT true,
        event_types text[] NOT NULL DEFAULT '{*}',
        custom_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
        signing_secret text NOT NULL,
        created_by text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS _socket_metadata.webhook_deliveries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        endpoint_id uuid NOT NULL REFERENCES _socket_metadata.webhook_endpoints (id) ON DELETE CASCADE,
        event_id text NOT NULL,
        event_type text NOT NULL,
        payload jsonb NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failure', 'skipped')),
        attempts int NOT NULL DEFAULT 0,
        response_code int,
        response_body text,
        error text,
        next_attempt_at timestamptz DEFAULT now(),
        attempt_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint ON _socket_metadata.webhook_deliveries (endpoint_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON _socket_metadata.webhook_deliveries (next_attempt_at) WHERE status = 'pending';
      -- Headers and signing secrets are keys
      REVOKE ALL ON _socket_metadata.webhook_endpoints, _socket_metadata.webhook_deliveries FROM PUBLIC, anon, authenticated;`,
  })
  if (error) throw error
  isTableReady = true
}

export function resetPlatformWebhooksForTests() {
  isTableReady = false
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/** Where an endpoint belongs: one organization, or one project. */
export type WebhookOwner =
  | { scope: 'organization'; organizationId: number }
  | { scope: 'project'; projectRef: string }

type EndpointRow = {
  id: string
  scope: WebhookScope
  organization_id: number | null
  project_ref: string | null
  name: string
  url: string
  description: string
  enabled: boolean
  event_types: string[]
  custom_headers: Record<string, string>
  signing_secret: string
  created_by: string
  created_at: string
}

/** What the dashboard gets. The signing secret is shown once, when it is made. */
export type WebhookEndpoint = {
  id: string
  name: string
  url: string
  description: string
  enabled: boolean
  eventTypes: string[]
  customHeaders: { id: string; key: string; value: string }[]
  createdBy: string
  createdAt: string
}

const ENDPOINT_COLUMNS = `id::text, scope, organization_id, project_ref, name, url, description, enabled,
  event_types, custom_headers, signing_secret, created_by, created_at`

const MASK = '••••••••'

function toEndpoint(row: EndpointRow): WebhookEndpoint {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    description: row.description,
    enabled: row.enabled,
    eventTypes: row.event_types,
    // Header values can be keys: the dashboard gets their names, not their values
    customHeaders: Object.keys(row.custom_headers ?? {}).map((key, index) => ({
      id: `header-${index}`,
      key,
      value: MASK,
    })),
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

const ownerWhere = (owner: WebhookOwner) =>
  owner.scope === 'organization'
    ? { sql: `scope = 'organization' AND organization_id = $1`, value: owner.organizationId }
    : { sql: `scope = 'project' AND project_ref = $1`, value: owner.projectRef }

export type WebhookEndpointInput = {
  name?: unknown
  url?: unknown
  description?: unknown
  enabled?: unknown
  eventTypes?: unknown
  customHeaders?: unknown
}

const text = (value: unknown, max: number, what: string) => {
  const result = typeof value === 'string' ? value.trim() : ''
  if (result.length > max) throw new WebhookInputError(`${what} is too long`)
  return result
}

export function validateEndpoint(
  scope: WebhookScope,
  input: WebhookEndpointInput,
  /** Headers the endpoint has now: a value sent back masked means "keep it" */
  current: Record<string, string> = {}
) {
  let url: string
  let headers: Record<string, string>
  try {
    url = validateWebhookUrl(input.url)
    const given: Record<string, string> = {}
    for (const header of Array.isArray(input.customHeaders) ? input.customHeaders : []) {
      const key = typeof header?.key === 'string' ? header.key.trim() : ''
      const value = typeof header?.value === 'string' ? header.value.trim() : ''
      if (!key || !value) continue
      given[key] = value === MASK && current[key] !== undefined ? current[key] : value
    }
    headers = validateWebhookHeaders(given)
  } catch (error) {
    if (error instanceof WebhookAddressError) throw new WebhookInputError(error.message)
    throw error
  }
  const allowed = eventTypesFor(scope) as string[]
  const asked = Array.isArray(input.eventTypes)
    ? input.eventTypes.filter((type): type is string => typeof type === 'string')
    : []
  const eventTypes = asked.includes('*') || asked.length === 0 ? ['*'] : [...new Set(asked)]
  for (const type of eventTypes) {
    if (type !== '*' && !allowed.includes(type)) {
      throw new WebhookInputError(`"${type.slice(0, 60)}" is not an event Socket sends here`)
    }
  }
  return {
    name: text(input.name, 100, 'The name'),
    url,
    description: text(input.description, 500, 'The description'),
    enabled: input.enabled !== false,
    eventTypes,
    headers,
  }
}

export async function listEndpoints(owner: WebhookOwner): Promise<WebhookEndpoint[]> {
  await ensureTables()
  const where = ownerWhere(owner)
  const { data, error } = await executeQuery<EndpointRow>({
    query: `SELECT ${ENDPOINT_COLUMNS} FROM _socket_metadata.webhook_endpoints WHERE ${where.sql} ORDER BY created_at DESC`,
    parameters: [where.value],
  })
  if (error) throw error
  return (data ?? []).map(toEndpoint)
}

async function endpointRow(owner: WebhookOwner, id: string): Promise<EndpointRow | null> {
  await ensureTables()
  if (!isUuid(id)) return null
  const where = ownerWhere(owner)
  const { data, error } = await executeQuery<EndpointRow>({
    query: `SELECT ${ENDPOINT_COLUMNS} FROM _socket_metadata.webhook_endpoints WHERE ${where.sql} AND id = $2::uuid`,
    parameters: [where.value, id],
  })
  if (error) throw error
  return data?.[0] ?? null
}

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

export async function createEndpoint(
  owner: WebhookOwner,
  input: WebhookEndpointInput,
  createdBy = ''
): Promise<{ endpoint: WebhookEndpoint; signingSecret: string }> {
  const values = validateEndpoint(owner.scope, input)
  if ((await listEndpoints(owner)).length >= MAX_ENDPOINTS) {
    throw new WebhookInputError(`At most ${MAX_ENDPOINTS} endpoints`)
  }
  const signingSecret = newSigningSecret()
  const { data, error } = await executeQuery<EndpointRow>({
    query: `
      INSERT INTO _socket_metadata.webhook_endpoints
        (scope, organization_id, project_ref, name, url, description, enabled, event_types, custom_headers, signing_secret, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::jsonb, $10, $11)
      RETURNING ${ENDPOINT_COLUMNS}`,
    parameters: [
      owner.scope,
      owner.scope === 'organization' ? owner.organizationId : null,
      owner.scope === 'project' ? owner.projectRef : null,
      values.name,
      values.url,
      values.description,
      values.enabled,
      values.eventTypes,
      JSON.stringify(values.headers),
      signingSecret,
      createdBy.slice(0, 200),
    ],
  })
  if (error) throw error
  return { endpoint: toEndpoint(data![0]), signingSecret }
}

export async function updateEndpoint(
  owner: WebhookOwner,
  id: string,
  input: WebhookEndpointInput
): Promise<WebhookEndpoint | null> {
  const row = await endpointRow(owner, id)
  if (!row) return null
  const values = validateEndpoint(owner.scope, input, row.custom_headers)
  const { data, error } = await executeQuery<EndpointRow>({
    query: `
      UPDATE _socket_metadata.webhook_endpoints
      SET name = $2, url = $3, description = $4, enabled = $5, event_types = $6::text[], custom_headers = $7::jsonb
      WHERE id = $1::uuid RETURNING ${ENDPOINT_COLUMNS}`,
    parameters: [
      id,
      values.name,
      values.url,
      values.description,
      values.enabled,
      values.eventTypes,
      JSON.stringify(values.headers),
    ],
  })
  if (error) throw error
  return toEndpoint(data![0])
}

export async function deleteEndpoint(owner: WebhookOwner, id: string): Promise<boolean> {
  if (!(await endpointRow(owner, id))) return false
  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.webhook_endpoints WHERE id = $1::uuid`,
    parameters: [id],
  })
  if (error) throw error
  return true
}

/** Replaces the signing secret. The old one stops working at once. */
export async function regenerateSecret(owner: WebhookOwner, id: string): Promise<string | null> {
  if (!(await endpointRow(owner, id))) return null
  const signingSecret = newSigningSecret()
  const { error } = await executeQuery({
    query: `UPDATE _socket_metadata.webhook_endpoints SET signing_secret = $2 WHERE id = $1::uuid`,
    parameters: [id, signingSecret],
  })
  if (error) throw error
  return signingSecret
}

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

type DeliveryRow = {
  id: string
  endpoint_id: string
  event_id: string
  event_type: string
  payload: unknown
  status: 'pending' | 'success' | 'failure' | 'skipped'
  attempts: number
  response_code: number | null
  response_body: string | null
  error: string | null
  next_attempt_at: string | null
  attempt_at: string
  created_at: string
}

export type WebhookDelivery = {
  id: string
  endpointId: string
  eventType: string
  status: DeliveryRow['status']
  responseCode?: number
  attemptAt: string
  /** What was sent */
  payload: unknown
  /** The start of what came back */
  responseBody: string | null
  error: string | null
  attempts: number
  nextAttemptAt: string | null
}

const DELIVERY_COLUMNS = `id::text, endpoint_id::text, event_id, event_type, payload, status, attempts,
  response_code, response_body, error, next_attempt_at, attempt_at, created_at`

const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  endpointId: row.endpoint_id,
  eventType: row.event_type,
  status: row.status,
  responseCode: row.response_code ?? undefined,
  attemptAt: row.attempt_at,
  payload: row.payload,
  responseBody: row.response_body,
  error: row.error,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
})

/** The newest deliveries of every endpoint of the owner. */
export async function listDeliveries(owner: WebhookOwner, limit = 200): Promise<WebhookDelivery[]> {
  await ensureTables()
  const where = ownerWhere(owner)
  const { data, error } = await executeQuery<DeliveryRow>({
    query: `
      SELECT ${DELIVERY_COLUMNS.replace(/(^|, )(id|endpoint_id)::text/g, '$1d.$2::text')}
      FROM _socket_metadata.webhook_deliveries d
      WHERE d.endpoint_id IN (SELECT id FROM _socket_metadata.webhook_endpoints WHERE ${where.sql})
      ORDER BY d.created_at DESC LIMIT ${Math.min(Math.max(1, Math.floor(limit)), 500)}`,
    parameters: [where.value],
  })
  if (error) throw error
  return (data ?? []).map(toDelivery)
}

export type PlatformEvent = {
  type: PlatformEventType
  /** The project the event is about, by its internal ID */
  projectRef?: string
  /** The organization the event is about. Left out: the organization of the project */
  organizationId?: number
  data?: Record<string, unknown>
}

export function eventPayload(event: PlatformEvent, id: string, at: Date) {
  return {
    id,
    type: event.type,
    timestamp: at.toISOString(),
    data: {
      ...(event.projectRef ? { project_ref: event.projectRef } : {}),
      ...(event.organizationId ? { organization_id: event.organizationId } : {}),
      ...event.data,
    },
  }
}

/**
 * Records that something happened. One delivery is queued for every endpoint that listens;
 * the scheduler sends them. Never throws: the thing that happened must not fail because a
 * webhook could not be queued.
 */
export async function emitPlatformEvent(event: PlatformEvent): Promise<number> {
  try {
    await ensureTables()
    const id = `evt_${crypto.randomUUID()}`
    const { data, error } = await executeQuery<{ id: string }>({
      // An endpoint of the organization hears about all its projects; a project's endpoint
      // only about that project
      query: `
        WITH about AS (
          SELECT $2::text AS project_ref,
                 coalesce($3::bigint, (SELECT organization_id FROM _socket_metadata.projects WHERE ref = $2::text)) AS organization_id
        )
        INSERT INTO _socket_metadata.webhook_deliveries (endpoint_id, event_id, event_type, payload)
        SELECT e.id, $4, $1, $5::jsonb
        FROM _socket_metadata.webhook_endpoints e, about
        WHERE e.enabled
          AND (e.event_types @> ARRAY['*'] OR e.event_types @> ARRAY[$1::text])
          AND (
            (e.scope = 'organization' AND e.organization_id = about.organization_id)
            OR (e.scope = 'project' AND e.project_ref = about.project_ref AND NOT $6::boolean)
          )
        RETURNING id::text`,
      parameters: [
        event.type,
        event.projectRef ?? null,
        event.organizationId ?? null,
        id,
        JSON.stringify(eventPayload(event, id, new Date())),
        ORGANIZATION_ONLY.includes(event.type),
      ],
    })
    if (error) throw error
    return data?.length ?? 0
  } catch (error) {
    console.error(`Could not queue webhooks for ${event.type}:`, error)
    return 0
  }
}

/** When the next attempt is due after `attempts` failed ones, or null when it was the last. */
export function nextAttemptAt(attempts: number, now: Date): Date | null {
  const minutes = RETRY_AFTER_MINUTES[attempts - 1]
  return minutes === undefined ? null : new Date(now.getTime() + minutes * 60 * 1000)
}

type SendableRow = DeliveryRow & {
  url: string
  custom_headers: Record<string, string>
  signing_secret: string
}

/** Sends once and records what came back. `once`: a failure is final, nothing is tried again. */
async function attempt(row: SendableRow, once = false) {
  const result = await sendWebhook({
    url: row.url,
    headers: row.custom_headers,
    body: row.payload,
    secret: row.signing_secret,
    // The same for every attempt, so the receiver can tell a repeat
    id: row.event_id,
  })
  const attempts = row.attempts + 1
  const next = result.ok || once ? null : nextAttemptAt(attempts, new Date())
  const status = result.ok ? 'success' : next ? 'pending' : 'failure'
  const { data, error } = await executeQuery<DeliveryRow>({
    query: `
      UPDATE _socket_metadata.webhook_deliveries
      SET status = $2, attempts = $3, response_code = $4, response_body = $5, error = $6,
          next_attempt_at = $7::timestamptz, attempt_at = now()
      WHERE id = $1::uuid RETURNING ${DELIVERY_COLUMNS}`,
    parameters: [
      row.id,
      status,
      attempts,
      result.status,
      result.responseBody.slice(0, 4000) || null,
      result.error,
      next ? next.toISOString() : null,
    ],
  })
  if (error) throw error
  return toDelivery(data![0])
}

const DUE_COLUMNS = DELIVERY_COLUMNS.replace(/(^|, )(id|endpoint_id)::text/g, '$1d.$2::text')

let isSending = false

/** Sends what is due. Called every minute by the scheduler. */
export async function sendDueDeliveries(): Promise<{ sent: number }> {
  if (isSending) return { sent: 0 }
  isSending = true
  try {
    await ensureTables()
    const { data, error } = await executeQuery<SendableRow>({
      query: `
        SELECT ${DUE_COLUMNS}, e.url, e.custom_headers, e.signing_secret
        FROM _socket_metadata.webhook_deliveries d
        JOIN _socket_metadata.webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND e.enabled
        ORDER BY d.next_attempt_at LIMIT ${SEND_PER_TICK}`,
    })
    if (error) throw error
    let sent = 0
    for (const row of data ?? []) {
      await attempt(row)
      sent++
    }
    // What waits for an endpoint that was switched off is not sent later, out of order
    await executeQuery({
      query: `
        UPDATE _socket_metadata.webhook_deliveries d SET status = 'skipped', next_attempt_at = NULL
        FROM _socket_metadata.webhook_endpoints e
        WHERE e.id = d.endpoint_id AND NOT e.enabled AND d.status = 'pending';
        DELETE FROM _socket_metadata.webhook_deliveries WHERE created_at < now() - interval '${KEEP_DELIVERIES_DAYS} days';`,
    })
    return { sent }
  } finally {
    isSending = false
  }
}

async function deliveryForSending(owner: WebhookOwner, id: string) {
  await ensureTables()
  if (!isUuid(id)) return null
  const where = ownerWhere(owner)
  const { data, error } = await executeQuery<SendableRow>({
    query: `
      SELECT ${DUE_COLUMNS}, e.url, e.custom_headers, e.signing_secret
      FROM _socket_metadata.webhook_deliveries d
      JOIN _socket_metadata.webhook_endpoints e ON e.id = d.endpoint_id
      WHERE d.id = $2::uuid AND e.${where.sql.replace(' AND ', ' AND e.')}`,
    parameters: [where.value, id],
  })
  if (error) throw error
  return data?.[0] ?? null
}

/** Sends a delivery again, now. A delivery that arrived is not sent twice. */
export async function retryDelivery(
  owner: WebhookOwner,
  id: string
): Promise<WebhookDelivery | null> {
  const row = await deliveryForSending(owner, id)
  if (!row) return null
  if (row.status === 'success') return toDelivery(row)
  return attempt(row)
}

/** Sends a test event to one endpoint, now, and returns what came back. */
export async function sendTestEvent(
  owner: WebhookOwner,
  endpointId: string
): Promise<WebhookDelivery | null> {
  const endpoint = await endpointRow(owner, endpointId)
  if (!endpoint) return null
  const id = `evt_${crypto.randomUUID()}`
  const payload = eventPayload(
    {
      type: 'webhook.test',
      projectRef: endpoint.project_ref ?? undefined,
      organizationId: endpoint.organization_id ?? undefined,
      data: { message: 'This is a test from Socket. Real events arrive in this form.' },
    },
    id,
    new Date()
  )
  const { data, error } = await executeQuery<{ id: string }>({
    query: `
      INSERT INTO _socket_metadata.webhook_deliveries (endpoint_id, event_id, event_type, payload, next_attempt_at)
      VALUES ($1::uuid, $2, 'webhook.test', $3::jsonb, NULL) RETURNING id::text`,
    parameters: [endpointId, id, JSON.stringify(payload)],
  })
  if (error) throw error
  const row = await deliveryForSending(owner, data![0].id)
  if (!row) return null
  // A test is tried once: its result is the answer to the click
  return attempt(row, true)
}

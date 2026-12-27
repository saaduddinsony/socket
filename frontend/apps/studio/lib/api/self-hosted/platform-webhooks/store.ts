// Webhook endpoints and what was sent to them: `_socket_metadata.platform_webhook_endpoints`
// and `_socket_metadata.platform_webhook_deliveries`.
//
// The signing secret and the custom headers (which often hold a token of the receiver) are
// stored sealed, like every other secret of the dashboard. The secret is shown once.

import crypto from 'node:crypto'

import { openSecret, sealSecret } from '../project-settings'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery, type QueryOptions } from '../query'
import { databaseMark, ensureServerKeys, SERVER_KEYS_TABLE } from '../server-keys'
import { EVENT_TYPES, newSigningSecret, type WebhookScope } from './events'
import { checkEndpointUrl, headerProblem } from './send'

/** An organization, or one project of it. */
export type WebhookOwner =
  | { scope: 'organization'; organizationId: number }
  | { scope: 'project'; projectRef: string }

export type WebhookHeader = { id: string; key: string; value: string }

export type WebhookEndpoint = {
  id: string
  name: string
  url: string
  description: string
  enabled: boolean
  /** Why Socket turned it off by itself */
  disabledReason: string | null
  eventTypes: string[]
  customHeaders: WebhookHeader[]
  createdBy: string
  createdAt: string
}

export type WebhookDelivery = {
  id: string
  endpointId: string
  /** The same for every endpoint the event went to, and for every attempt: `webhook-id` */
  eventId: string
  eventType: string
  status: 'pending' | 'success' | 'failure' | 'skipped'
  attempts: number
  responseCode?: number
  responseBody?: string
  error?: string
  payload: string
  createdAt: string
  attemptAt: string
  nextAttemptAt?: string
}

/** A problem with the request that its sender can solve. The message is shown as is. */
export class WebhookError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
    this.name = 'WebhookError'
  }
}

const MAX_ENDPOINTS = 50
/** What the page shows for one endpoint. Older ones stay in the table until they are cleared. */
const SHOWN_DELIVERIES = 500

// Socket's own tables are in the default database, whatever project a request is about
export async function webhookQuery<T = unknown>(options: QueryOptions): Promise<T[]> {
  await ensureWebhookTables()
  return rawQuery<T>(options)
}

async function rawQuery<T>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>(options))
  if (error) throw error
  return data ?? []
}

const shared = globalThis as unknown as {
  /** Per database, see `databaseMark`: a restore can bring one without the tables */
  __socketWebhookTables?: { mark: string; done: Promise<void> }
}

function ensureWebhookTables(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketWebhookTables?.mark === mark) return shared.__socketWebhookTables.done
  const done = rawQuery({
    query: `
      ${SERVER_KEYS_TABLE}
      CREATE TABLE IF NOT EXISTS _socket_metadata.platform_webhook_endpoints (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id INTEGER,
        project_ref TEXT,
        name TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        disabled_reason TEXT,
        event_types TEXT[] NOT NULL,
        custom_headers TEXT,
        secret TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK ((organization_id IS NULL) <> (project_ref IS NULL))
      );
      CREATE INDEX IF NOT EXISTS platform_webhook_endpoints_organization_idx
        ON _socket_metadata.platform_webhook_endpoints (organization_id);
      CREATE INDEX IF NOT EXISTS platform_webhook_endpoints_project_idx
        ON _socket_metadata.platform_webhook_endpoints (project_ref);

      CREATE TABLE IF NOT EXISTS _socket_metadata.platform_webhook_deliveries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        endpoint_id UUID NOT NULL
          REFERENCES _socket_metadata.platform_webhook_endpoints(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        response_code INTEGER,
        response_body TEXT,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        attempted_at TIMESTAMPTZ,
        next_attempt_at TIMESTAMPTZ DEFAULT now(),
        locked_until TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS platform_webhook_deliveries_endpoint_idx
        ON _socket_metadata.platform_webhook_deliveries (endpoint_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS platform_webhook_deliveries_due_idx
        ON _socket_metadata.platform_webhook_deliveries (next_attempt_at) WHERE status = 'pending';

      REVOKE ALL ON _socket_metadata.platform_webhook_endpoints,
        _socket_metadata.platform_webhook_deliveries
        FROM postgres, service_role, anon, authenticated;
    `,
  }).then(ensureServerKeys)
  shared.__socketWebhookTables = { mark, done }
  done.catch(() => {
    if (shared.__socketWebhookTables?.done === done) shared.__socketWebhookTables = undefined
  })
  return done
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

type EndpointRow = SealedFor & {
  name: string
  description: string
  enabled: boolean
  disabled_reason: string | null
  custom_headers: string | null
  created_by: string
  created_at: string
}

const ENDPOINT_COLUMNS = `id, organization_id, project_ref, name, url, description, enabled, disabled_reason, event_types,
  custom_headers, created_by, created_at`

/** What the secrets of an endpoint are sealed for. */
export type SealedFor = {
  id: string
  organization_id: number | null
  project_ref: string | null
  url: string
  event_types: string[]
}

/**
 * The secrets open only for the address and the events they were saved with. An endpoint that
 * was changed in the database, and not by Studio, gets no messages.
 */
const purposeOf = (row: SealedFor, what: 'secret' | 'headers') =>
  `platform-webhook-${what}:${JSON.stringify([
    row.id,
    row.organization_id === null ? null : Number(row.organization_id),
    row.project_ref,
    row.url,
    row.event_types,
  ])}`

const sealHeaders = (row: SealedFor, headers: { key: string; value: string }[]) =>
  headers.length > 0 ? sealSecret(JSON.stringify(headers), purposeOf(row, 'headers')) : null
export const openSigningSecret = (row: SealedFor & { secret: string }) =>
  openSecret(row.secret, purposeOf(row, 'secret'))

/** The custom headers of an endpoint, or none when they cannot be opened. */
export function openHeaders(
  row: SealedFor & { custom_headers: string | null }
): { key: string; value: string }[] {
  if (!row.custom_headers) return []
  try {
    const headers = JSON.parse(openSecret(row.custom_headers, purposeOf(row, 'headers')) ?? '[]')
    return Array.isArray(headers) ? headers : []
  } catch {
    return []
  }
}

const toEndpoint = (row: EndpointRow): WebhookEndpoint => ({
  id: row.id,
  name: row.name,
  url: row.url,
  description: row.description,
  enabled: row.enabled,
  disabledReason: row.disabled_reason,
  eventTypes: row.event_types,
  customHeaders: openHeaders(row).map((header, index) => ({
    id: `${row.id}-${index}`,
    ...header,
  })),
  createdBy: row.created_by,
  createdAt: new Date(row.created_at).toISOString(),
})

/** The condition that a row belongs to the owner, with its value as parameter `$1`. */
const ownedBy = (owner: WebhookOwner) =>
  owner.scope === 'organization' ? 'organization_id = $1::integer' : 'project_ref = $1::text'
const ownerValue = (owner: WebhookOwner) =>
  owner.scope === 'organization' ? owner.organizationId : owner.projectRef

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)

function endpointIdOf(value: unknown): string {
  if (!isUuid(value)) throw new WebhookError('Endpoint not found', 404)
  return value
}

/** Checks what the form sent. */
export function checkEndpointInput(scope: WebhookScope, input: unknown) {
  const given = (input ?? {}) as Record<string, unknown>
  const text = (value: unknown, limit: number, label: string) => {
    const result = typeof value === 'string' ? value.trim() : ''
    if (result.length > limit) throw new WebhookError(`${label} is longer than ${limit} characters`)
    return result
  }

  let url: string
  try {
    url = checkEndpointUrl(given.url).toString()
  } catch (error) {
    throw new WebhookError(error instanceof Error ? error.message : 'The address is not valid')
  }
  if (url.length > 2048) throw new WebhookError('The address is longer than 2048 characters')

  const known = EVENT_TYPES[scope] as readonly string[]
  const wanted = Array.isArray(given.eventTypes) ? given.eventTypes.map(String) : []
  const unknown = wanted.find((type) => type !== '*' && !known.includes(type))
  if (unknown) throw new WebhookError(`Socket has no event "${unknown.slice(0, 60)}" here`)
  if (wanted.length === 0) throw new WebhookError('Choose at least one event')

  const rows = Array.isArray(given.customHeaders) ? given.customHeaders : []
  const headers = rows
    .map((row) => ({
      key: String((row as WebhookHeader)?.key ?? '').trim(),
      value: String((row as WebhookHeader)?.value ?? '').trim(),
    }))
    .filter((header) => header.key || header.value)
  if (headers.length > 20) throw new WebhookError('An endpoint can have 20 custom headers')
  const seen = new Set<string>()
  for (const { key, value } of headers) {
    const problem = headerProblem(key, value)
    if (problem) throw new WebhookError(problem)
    if (seen.has(key.toLowerCase())) throw new WebhookError(`The header "${key}" is there twice`)
    seen.add(key.toLowerCase())
  }

  return {
    name: text(given.name, 64, 'The name'),
    url,
    description: text(given.description, 512, 'The description'),
    enabled: given.enabled !== false,
    eventTypes: wanted.includes('*') ? ['*'] : [...new Set(wanted)],
    customHeaders: headers,
  }
}

export async function listEndpoints(owner: WebhookOwner): Promise<WebhookEndpoint[]> {
  const rows = await webhookQuery<EndpointRow>({
    query: `
      SELECT ${ENDPOINT_COLUMNS} FROM _socket_metadata.platform_webhook_endpoints
      WHERE ${ownedBy(owner)} ORDER BY created_at DESC
    `,
    parameters: [ownerValue(owner)],
  })
  return rows.map(toEndpoint)
}

export async function createEndpoint(owner: WebhookOwner, input: unknown, createdBy: string) {
  const endpoint = checkEndpointInput(owner.scope, input)
  const signingSecret = newSigningSecret()
  const row: SealedFor = {
    id: crypto.randomUUID(),
    organization_id: owner.scope === 'organization' ? owner.organizationId : null,
    project_ref: owner.scope === 'project' ? owner.projectRef : null,
    url: endpoint.url,
    event_types: endpoint.eventTypes,
  }
  // The tables come first: with them comes the key that seals
  await ensureWebhookTables()
  const rows = await webhookQuery<EndpointRow>({
    query: `
      INSERT INTO _socket_metadata.platform_webhook_endpoints (
        ${owner.scope === 'organization' ? 'organization_id' : 'project_ref'},
        name, url, description, enabled, event_types, custom_headers, secret, created_by, id
      )
      SELECT $1${owner.scope === 'organization' ? '::integer' : '::text'}, $2::text, $3::text,
             $4::text, $5::boolean, $6::text[], $7::text, $8::text, $9::text, $10::uuid
      WHERE (
        SELECT count(*) FROM _socket_metadata.platform_webhook_endpoints WHERE ${ownedBy(owner)}
      ) < ${MAX_ENDPOINTS}
      RETURNING ${ENDPOINT_COLUMNS}
    `,
    parameters: [
      ownerValue(owner),
      endpoint.name,
      endpoint.url,
      endpoint.description,
      endpoint.enabled,
      endpoint.eventTypes,
      sealHeaders(row, endpoint.customHeaders),
      sealSecret(signingSecret, purposeOf(row, 'secret')),
      createdBy,
      row.id,
    ],
  })
  if (rows.length === 0) {
    throw new WebhookError(`There are already ${MAX_ENDPOINTS} endpoints here. Delete one first.`)
  }
  return { endpoint: toEndpoint(rows[0]), signingSecret }
}

const CHANGED = 'The endpoint was changed at the same moment. Load the page again.'

async function getSealed(owner: WebhookOwner, id: string) {
  const rows = await webhookQuery<SealedFor & { secret: string }>({
    query: `
      SELECT id, organization_id, project_ref, url, event_types, secret
      FROM _socket_metadata.platform_webhook_endpoints WHERE id = $2::uuid AND ${ownedBy(owner)}
    `,
    parameters: [ownerValue(owner), id],
  })
  if (rows.length === 0) throw new WebhookError('Endpoint not found', 404)
  return rows[0]
}

export async function updateEndpoint(owner: WebhookOwner, id: unknown, input: unknown) {
  const endpointId = endpointIdOf(id)
  const endpoint = checkEndpointInput(owner.scope, input)
  const current = await getSealed(owner, endpointId)
  const signingSecret = openSigningSecret(current)
  if (!signingSecret) {
    throw new WebhookError('The signing secret cannot be read. Regenerate it, then save again.', 409)
  }
  const next = { ...current, url: endpoint.url, event_types: endpoint.eventTypes }
  const rows = await webhookQuery<EndpointRow>({
    query: `
      UPDATE _socket_metadata.platform_webhook_endpoints
      SET name = $3, url = $4, description = $5, enabled = $6, event_types = $7::text[],
          custom_headers = $8, secret = $9, updated_at = now(),
          disabled_reason = CASE WHEN $6 THEN NULL ELSE disabled_reason END
      WHERE id = $2::uuid AND ${ownedBy(owner)} AND secret = $10
      RETURNING ${ENDPOINT_COLUMNS}
    `,
    parameters: [
      ownerValue(owner),
      endpointId,
      endpoint.name,
      endpoint.url,
      endpoint.description,
      endpoint.enabled,
      endpoint.eventTypes,
      sealHeaders(next, endpoint.customHeaders),
      sealSecret(signingSecret, purposeOf(next, 'secret')),
      current.secret,
    ],
  })
  if (rows.length === 0) throw new WebhookError(CHANGED, 409)
  return toEndpoint(rows[0])
}

export async function deleteEndpoint(owner: WebhookOwner, id: unknown) {
  const rows = await webhookQuery<{ id: string }>({
    query: `
      DELETE FROM _socket_metadata.platform_webhook_endpoints
      WHERE id = $2::uuid AND ${ownedBy(owner)} RETURNING id
    `,
    parameters: [ownerValue(owner), endpointIdOf(id)],
  })
  if (rows.length === 0) throw new WebhookError('Endpoint not found', 404)
}

/** A new secret takes the place of the old one at once, for messages that wait too. */
export async function regenerateSecret(owner: WebhookOwner, id: unknown) {
  const signingSecret = newSigningSecret()
  const current = await getSealed(owner, endpointIdOf(id))
  const rows = await webhookQuery<{ id: string }>({
    query: `
      UPDATE _socket_metadata.platform_webhook_endpoints SET secret = $3, updated_at = now()
      WHERE id = $2::uuid AND ${ownedBy(owner)} AND secret = $4 RETURNING id
    `,
    parameters: [
      ownerValue(owner),
      current.id,
      sealSecret(signingSecret, purposeOf(current, 'secret')),
      current.secret,
    ],
  })
  if (rows.length === 0) throw new WebhookError(CHANGED, 409)
  return signingSecret
}

/** Removes every endpoint of an organization or a project that is being deleted for good. */
export async function removeEndpointsOf(owner: WebhookOwner) {
  await webhookQuery({
    query: `DELETE FROM _socket_metadata.platform_webhook_endpoints WHERE ${ownedBy(owner)}`,
    parameters: [ownerValue(owner)],
  })
}

// ---------------------------------------------------------------------------
// Deliveries
// ---------------------------------------------------------------------------

type DeliveryRow = {
  id: string
  endpoint_id: string
  event_id: string
  event_type: string
  payload: string
  status: WebhookDelivery['status']
  attempts: number
  response_code: number | null
  response_body: string | null
  error: string | null
  created_at: string
  attempted_at: string | null
  next_attempt_at: string | null
}

const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  endpointId: row.endpoint_id,
  eventId: row.event_id,
  eventType: row.event_type,
  status: row.status,
  attempts: Number(row.attempts),
  responseCode: row.response_code ?? undefined,
  responseBody: row.response_body ?? undefined,
  error: row.error ?? undefined,
  payload: row.payload,
  createdAt: new Date(row.created_at).toISOString(),
  attemptAt: new Date(row.attempted_at ?? row.created_at).toISOString(),
  nextAttemptAt:
    row.status === 'pending' && row.next_attempt_at
      ? new Date(row.next_attempt_at).toISOString()
      : undefined,
})

/** The newest deliveries of one endpoint. */
export async function listDeliveries(owner: WebhookOwner, id: unknown): Promise<WebhookDelivery[]> {
  const rows = await webhookQuery<DeliveryRow>({
    query: `
      SELECT d.id, d.endpoint_id, d.event_id, d.event_type, d.payload, d.status, d.attempts,
             d.response_code, d.response_body, d.error, d.created_at, d.attempted_at,
             d.next_attempt_at
      FROM _socket_metadata.platform_webhook_deliveries d
      WHERE d.endpoint_id = (
        SELECT id FROM _socket_metadata.platform_webhook_endpoints
        WHERE id = $2::uuid AND ${ownedBy(owner)}
      )
      ORDER BY d.created_at DESC
      LIMIT ${SHOWN_DELIVERIES}
    `,
    parameters: [ownerValue(owner), endpointIdOf(id)],
  })
  return rows.map(toDelivery)
}

/** Sends a message again, now, with a full set of attempts. */
export async function requeueDelivery(owner: WebhookOwner, endpointId: unknown, id: unknown) {
  if (!isUuid(id)) throw new WebhookError('Delivery not found', 404)
  const rows = await webhookQuery<{ found: boolean; enabled: boolean; queued: boolean }>({
    query: `
      WITH wanted AS (
        SELECT d.id, d.status, e.enabled
        FROM _socket_metadata.platform_webhook_deliveries d
        JOIN _socket_metadata.platform_webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.id = $3::uuid AND e.id = $2::uuid AND e.${ownedBy(owner)}
      ), queued AS (
        UPDATE _socket_metadata.platform_webhook_deliveries d
        SET status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = NULL,
            response_code = NULL, response_body = NULL, error = NULL
        FROM wanted w
        WHERE d.id = w.id AND w.enabled AND d.status <> 'success'
          -- An attempt that is under way ends first
          AND (d.locked_until IS NULL OR d.locked_until < now())
        RETURNING d.id
      )
      SELECT TRUE AS found, enabled, EXISTS (SELECT FROM queued) AS queued FROM wanted
    `,
    parameters: [ownerValue(owner), endpointIdOf(endpointId), id],
  })
  if (!rows[0]?.found) throw new WebhookError('Delivery not found', 404)
  if (!rows[0].enabled) throw new WebhookError('Turn the endpoint on first, then try again.', 409)
}

/** Queues one message to one endpoint, on or off its list of events. Used by the test button. */
export async function queueFor(
  owner: WebhookOwner,
  endpointId: unknown,
  event: { id: string; type: string; body: string }
): Promise<string> {
  const rows = await webhookQuery<{ id: string }>({
    query: `
      INSERT INTO _socket_metadata.platform_webhook_deliveries
        (endpoint_id, event_id, event_type, payload)
      SELECT id, $3, $4, $5 FROM _socket_metadata.platform_webhook_endpoints
      WHERE id = $2::uuid AND enabled AND ${ownedBy(owner)}
      RETURNING id
    `,
    parameters: [ownerValue(owner), endpointIdOf(endpointId), event.id, event.type, event.body],
  })
  if (rows.length === 0) {
    throw new WebhookError('The endpoint is turned off or does not exist.', 409)
  }
  return rows[0].id
}

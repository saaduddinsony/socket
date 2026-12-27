// Stripe data in a project's own database, kept up to date.
//
// The work is done by the Stripe Sync Engine (npm `stripe-experiment-sync`, Apache 2.0), the
// same engine behind Supabase's Stripe integration, so the `stripe` schema has the same tables
// and an app that reads them needs no change. Supabase runs the engine in Edge Functions
// started by a database timer. Socket runs it here, inside Studio, so a project needs no
// functions, no queue and no extra container:
//
// - installing makes the tables, tells Stripe where to send changes, and copies what is there
// - Stripe's messages arrive at /socket/v1/stripe/webhook (`receiveStripeEvent`)
// - the scheduler copies everything again now and then, for messages that got lost
//
// The Stripe key and the signing secret are kept outside the database (../secrets.ts). The
// engine would keep the signing secret in `stripe._managed_webhooks`, where the project's SQL
// can read it, so the address at Stripe is made here and not by the engine.

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  embeddedMigrations,
  getTableName,
  runMigrationsFromContent,
  StripeSync,
  StripeSyncWorker,
  VERSION,
} from 'stripe-experiment-sync'
import { parseSchemaComment } from 'stripe-experiment-sync/supabase'

import { POSTGRES_HOST } from '../../constants'
import { getProjectStack, isProjectStackPaused, ProjectRemovedError } from '../../metadata'
import { SettingsError } from '../../project-settings'
import { currentStack, type ProjectStack, runWithProjectStack } from '../../project-stack'
import { executeProjectSql } from '../../project-role'
import { executeQuery } from '../../query'
import {
  getIntegrationSecrets,
  projectsWithSecrets,
  setIntegrationSecrets,
  type StripeSecrets,
} from '../secrets'
import { addressProblem } from '../address'
import { applyStripeEvent, readObjectsAgain } from './events'
import { isSignedByStripe } from './signature'
import spec from './spec.json'

export { VERSION }

/** How the engine marks an address at Stripe as its own */
const WEBHOOK_MARK = 'socket-stripe-sync'

const HOUR = 60 * 60 * 1000
/** Everything is copied again this often. More often when Stripe cannot reach this server. */
const FULL_SYNC_EVERY = {
  withWebhook: 24 * HOUR,
  withoutWebhook: 6 * HOUR,
  afterError: HOUR,
}

// Small on purpose: this runs inside the dashboard, often on a server with 2 GB of memory
const WORKERS = 2
const REQUESTS_PER_SECOND = 10
/** Failures in a row after which a copy stops. The engine's workers alone would try for ever. */
const GIVE_UP_AFTER = 20

// The engine reports every step. Only trouble is worth a line in the log, and only its
// message: an error object can carry the request that failed, with the key in its headers.
const logger = {
  info: () => {},
  warn: (...parts: unknown[]) => console.warn(`Stripe sync: ${wordsOf(parts)}`),
  error: (...parts: unknown[]) => console.error(`Stripe sync: ${wordsOf(parts)}`),
}

function wordsOf(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string') return part
      if (part instanceof Error) return part.message
      const inner = (part as { error?: unknown; err?: unknown } | null) ?? {}
      const error = inner.error ?? inner.err
      return error instanceof Error ? error.message : ''
    })
    .filter(Boolean)
    .map(withoutKeys)
    .join(' ')
}

/** No message of ours ever repeats a key, whatever an error text quotes. */
export const withoutKeys = (text: string) =>
  text.replace(/\b(sk|rk|whsec)_[A-Za-z0-9_*]+/g, '$1_...')

const messageOf = (error: unknown) =>
  withoutKeys(error instanceof Error ? error.message : String(error)).slice(0, 300)

function databaseUrl(stack: ProjectStack): string {
  const host =
    stack.kind === 'default' ? process.env.POSTGRES_TOOLS_HOST || POSTGRES_HOST : stack.postgresHost
  // As `postgres`, the owner of a project's own tables, so that its migrations can build on these
  const login = `postgres:${encodeURIComponent(stack.postgresPassword)}`
  return `postgresql://${login}@${host}:${stack.postgresPort}/${stack.postgresDatabase}`
}

// ---------------------------------------------------------------------------
// The engine of each project
// ---------------------------------------------------------------------------

type Running = { key: string; url: string; engine: Promise<StripeSync> }

const shared = globalThis as unknown as {
  __socketStripeEngines?: Map<string, Running>
  /** Projects something long is running for: an installation, a full copy, a removal */
  __socketStripeBusy?: Set<string>
  /** When to look at a project again */
  __socketStripeNext?: Map<string, number>
}
const engines = (shared.__socketStripeEngines ??= new Map())
const busy = (shared.__socketStripeBusy ??= new Set())
const nextLook = (shared.__socketStripeNext ??= new Map())

async function closeEngine(ref: string) {
  const running = engines.get(ref)
  engines.delete(ref)
  await running?.engine.then((engine: StripeSync) => engine.close()).catch(() => {})
}

async function engineOf(ref: string, key: string): Promise<StripeSync> {
  const url = databaseUrl(currentStack())
  const known = engines.get(ref)
  if (known && known.key === key && known.url === url) return known.engine
  if (known) await closeEngine(ref)

  const engine = StripeSync.create({
    stripeSecretKey: key,
    schemaName: 'stripe',
    poolConfig: { connectionString: url, max: 3, idleTimeoutMillis: 30_000 },
    logger,
  }).then((made) => {
    // A connection lost while idle (a restart of the database) must not end Studio. The pool
    // opens a new one by itself.
    made.postgresClient.pool.on('error', () => {})
    readObjectsAgain(made)
    return made
  })
  engines.set(ref, { key, url, engine })
  engine.catch(() => {
    if (engines.get(ref)?.engine === engine) engines.delete(ref)
  })
  return engine
}

// ---------------------------------------------------------------------------
// The state people see: a comment on the schema, the same as Supabase's
// ---------------------------------------------------------------------------

async function readSchema(): Promise<{
  exists: boolean
  comment: string | null
}> {
  const { data, error } = await executeQuery<{ comment: string | null }>({
    query: `SELECT obj_description(oid, 'pg_namespace') AS comment FROM pg_namespace WHERE nspname = 'stripe'`,
  })
  if (error) throw error
  return { exists: !!data?.length, comment: data?.[0]?.comment ?? null }
}

type Status = 'installing' | 'installed' | 'install error' | 'uninstalling' | 'uninstall error'

async function writeStatus(status: Status, extra: Record<string, unknown> = {}) {
  const comment = JSON.stringify({
    status,
    newVersion: VERSION,
    ...extra,
  }).replace(/'/g, "''")
  const { error } = await executeQuery({
    query: `COMMENT ON SCHEMA stripe IS '${comment}'`,
  })
  if (error) throw error
}

export type StripeConnection = {
  /** Whether this server has the key. False after a restore on another server. */
  connected: boolean
  mode: 'live' | 'test' | null
  webhook: 'on' | 'off'
  webhookUrl: string | null
  webhookProblem: string | null
  syncing: boolean
}

export function stripeConnection(ref: string): StripeConnection {
  const saved = getIntegrationSecrets(ref, 'stripe')
  return {
    connected: !!saved,
    mode: saved ? (saved.key.includes('_live_') ? 'live' : 'test') : null,
    webhook: saved?.webhook ? 'on' : 'off',
    webhookUrl: saved?.webhook?.url ?? null,
    webhookProblem: saved?.webhookProblem ?? null,
    syncing: busy.has(ref),
  }
}

// ---------------------------------------------------------------------------
// Stripe's side
// ---------------------------------------------------------------------------

/** A few words for the page when Stripe refuses the key. */
async function checkKey(key: string) {
  let response: Response
  try {
    response = await fetch('https://api.stripe.com/v1/account', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new SettingsError('This server could not reach Stripe. Check its internet access.', 502)
  }
  if (response.ok) return
  const answer = await response.json().catch(() => null)
  throw new SettingsError(
    withoutKeys(answer?.error?.message || `Stripe refused the key (HTTP ${response.status})`)
  )
}

export const webhookAddress = (stack: ProjectStack) => `${stack.publicUrl}/socket/v1/stripe/webhook`

/**
 * Asks Stripe to send changes to this project. Only an address with Socket's own mark and this
 * very URL is replaced: the account can have others, of a hosted project for example.
 */
async function connectWebhook(engine: StripeSync, url: string) {
  const { webhookEndpoints } = engine.stripe
  const existing = await webhookEndpoints.list({ limit: 100 })
  for (const endpoint of existing.data) {
    if (endpoint.url === url && endpoint.metadata?.managed_by === WEBHOOK_MARK) {
      await webhookEndpoints.del(endpoint.id)
    }
  }
  const made = await webhookEndpoints.create({
    url,
    enabled_events: engine.webhook.getSupportedEventTypes(),
    description: 'Socket: keeps the stripe schema of a project up to date',
    metadata: { managed_by: WEBHOOK_MARK },
  })
  if (!made.secret) throw new Error('Stripe gave no signing secret')
  return { id: made.id, url, secret: made.secret }
}

// ---------------------------------------------------------------------------
// Installing and removing
// ---------------------------------------------------------------------------

async function makeTables(url: string) {
  // The engine reads its description of Stripe's fields from a file
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'socket-stripe-'))
  try {
    const openApiSpecPath = path.join(folder, 'spec.json')
    await fs.writeFile(openApiSpecPath, JSON.stringify(spec))
    await runMigrationsFromContent(
      { databaseUrl: url, schemaName: 'stripe', openApiSpecPath, logger },
      embeddedMigrations
    )
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
}

const KEY = /^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/

/**
 * Starts the installation for the project of this request and returns. The page follows it
 * through the comment on the schema. Installing again gives an installed engine a new key.
 */
export async function installStripeSync(input: unknown): Promise<void> {
  const stack = currentStack()
  const { ref } = stack
  const key = typeof input === 'string' ? input.trim() : ''
  if (key.startsWith('pk_')) {
    throw new SettingsError(
      'This is a publishable key, which cannot read your data. Use the secret key, or better a restricted key (rk_...).'
    )
  }
  if (!KEY.test(key)) {
    throw new SettingsError(
      'A Stripe secret key starts with sk_live_, sk_test_, rk_live_ or rk_test_.'
    )
  }
  if (busy.has(ref)) throw new SettingsError('Something is already running for this project.', 409)

  // From here on nobody else may start, so the checks below hold until the end
  busy.add(ref)
  try {
    const schema = await readSchema()
    if (schema.exists && parseSchemaComment(schema.comment ?? undefined).status === 'uninstalled') {
      throw new SettingsError(
        'This database already has a schema named "stripe" that Socket did not make. Rename it first: the sync needs that name and would change what is in it.',
        409
      )
    }
    await checkKey(key)
    if (!schema.exists) {
      const { error } = await executeQuery({
        query: 'CREATE SCHEMA stripe AUTHORIZATION postgres',
      })
      if (error) throw error
    }
    await writeStatus('installing', { startTime: Date.now() })
  } catch (error) {
    busy.delete(ref)
    throw error
  }

  void runWithProjectStack(stack, async () => {
    try {
      const before = getIntegrationSecrets(ref, 'stripe')
      await makeTables(databaseUrl(stack))
      const engine = await engineOf(ref, key)

      const url = webhookAddress(stack)
      const saved: StripeSecrets = { key }
      const problem = addressProblem(url, 'Stripe')
      if (problem) {
        saved.webhookProblem = problem
      } else {
        try {
          saved.webhook = await connectWebhook(engine, url)
        } catch (error) {
          saved.webhookProblem = messageOf(error)
        }
      }
      setIntegrationSecrets(ref, 'stripe', saved)
      // The one before may sit in another Stripe account, which only the old key can reach
      if (before?.webhook && before.key !== key) await disconnectWebhook(before)

      await writeStatus('installed', { installedAt: Date.now() })
      nextLook.set(ref, 0)
    } catch (error) {
      console.error(`Stripe sync: installing for ${ref} failed: ${messageOf(error)}`)
      await writeStatus('install error', {
        errorMessage: messageOf(error),
      }).catch(() => {})
    } finally {
      busy.delete(ref)
    }
    await runStripeSyncIfDue().catch(() => {})
  })
}

async function disconnectWebhook(saved: StripeSecrets) {
  if (!saved.webhook) return
  await fetch(
    `https://api.stripe.com/v1/webhook_endpoints/${encodeURIComponent(saved.webhook.id)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${saved.key}` },
      signal: AbortSignal.timeout(20_000),
    }
  ).catch(() => {})
}

/** Removes the tables with everything in them, the address at Stripe and the key. */
export async function uninstallStripeSync(): Promise<void> {
  const stack = currentStack()
  const { ref } = stack
  if (busy.has(ref)) {
    throw new SettingsError(
      'Stripe data is being copied right now. Try again when it is done.',
      409
    )
  }
  busy.add(ref)
  try {
    const schema = await readSchema()
    const { status } = parseSchemaComment(schema.comment ?? undefined)
    if (schema.exists && status === 'uninstalled') {
      throw new SettingsError('The schema "stripe" of this database was not made by Socket.', 409)
    }
    if (schema.exists) await writeStatus('uninstalling', { startTime: Date.now() })

    const saved = getIntegrationSecrets(ref, 'stripe')
    await closeEngine(ref)
    if (saved) await disconnectWebhook(saved)
    if (schema.exists) {
      const { error } = await executeProjectSql({
        query: 'DROP SCHEMA IF EXISTS stripe CASCADE',
      })
      if (error) {
        await writeStatus('uninstall error', {
          errorMessage: messageOf(error),
        }).catch(() => {})
        throw error
      }
    }
    // Last, so that a removal that failed half way can be tried again with the key
    setIntegrationSecrets(ref, 'stripe', undefined)
    nextLook.delete(ref)
  } finally {
    busy.delete(ref)
  }
}

/** When a project's data is gone for good: Stripe stops sending, and the key goes too. */
export async function forgetStripe(ref: string): Promise<void> {
  const saved = getIntegrationSecrets(ref, 'stripe')
  if (!saved) return
  await closeEngine(ref)
  await disconnectWebhook(saved)
  setIntegrationSecrets(ref, 'stripe', undefined)
}

// ---------------------------------------------------------------------------
// Keeping it up to date
// ---------------------------------------------------------------------------

export type EventAnswer = { status: number; message: string }

/** One message from Stripe, for the project of this request. */
export async function receiveStripeEvent(
  payload: Buffer,
  signature: string | undefined
): Promise<EventAnswer> {
  const { ref } = currentStack()
  const saved = getIntegrationSecrets(ref, 'stripe')
  // The same answer whether there is no Stripe here or the message is not from Stripe
  if (!saved?.webhook || !isSignedByStripe(payload, signature, saved.webhook.secret)) {
    return { status: 400, message: 'The signature is missing or wrong' }
  }
  try {
    const engine = await engineOf(ref, saved.key)
    await applyStripeEvent(ref, engine, JSON.parse(payload.toString('utf8')))
    return { status: 200, message: 'received' }
  } catch (error) {
    // Stripe sends it again later, for up to three days
    console.error(`Stripe sync: a message for ${ref} was not saved: ${messageOf(error)}`)
    return { status: 500, message: 'The message could not be saved' }
  }
}

/**
 * Copies every kind of object, page by page. A copy that was cut short, by a restart of Studio
 * for example, goes on where it stopped: the engine keeps its place in `stripe._sync_obj_runs`.
 */
async function copyEverything(engine: StripeSync) {
  const objects = engine.getSupportedSyncObjects()
  const tables = objects.map((object) => getTableName(object, engine.resourceRegistry))
  const run = await engine.reconciliationSync(objects, tables, false, 'socket', 0)
  if (!run) return
  await engine.postgresClient.resetStuckRunningObjects(run.accountId, run.runStartedAt)

  let failures = 0
  const workers: StripeSyncWorker[] = []
  const config = {
    ...engine.config,
    logger: {
      ...logger,
      error: (...parts: unknown[]) => {
        failures += 1
        if (failures <= 3) logger.error(...parts)
        if (failures === GIVE_UP_AFTER) for (const worker of workers) void worker.shutdown()
      },
    },
  }
  for (let count = 0; count < WORKERS; count++) {
    workers.push(
      new StripeSyncWorker(
        engine.stripe,
        config,
        engine.sigma,
        engine.postgresClient,
        run.accountId,
        engine.resourceRegistry,
        engine.sigmaRegistry,
        run,
        async (items, accountId, related) => {
          const saved = await engine.upsertAny(items, accountId, related)
          failures = 0
          return saved
        },
        Infinity,
        REQUESTS_PER_SECOND
      )
    )
  }
  for (const worker of workers) worker.start()
  await Promise.all(workers.map((worker) => worker.waitUntilDone()))
  if (failures >= GIVE_UP_AFTER) throw new Error('Too many failures in a row. Trying again later.')
  await engine.postgresClient.closeSyncRun(run.accountId, run.runStartedAt)
}

type LastRun = { closed_at: string | null; status: string }

/** Whether everything should be copied again, going by the last copy. */
export function isCopyDue(last: LastRun | undefined, hasWebhook: boolean, now = Date.now()) {
  // Never copied, or cut short
  if (!last?.closed_at) return true
  const every =
    last.status === 'error'
      ? FULL_SYNC_EVERY.afterError
      : hasWebhook
        ? FULL_SYNC_EVERY.withWebhook
        : FULL_SYNC_EVERY.withoutWebhook
  return now - new Date(last.closed_at).getTime() >= every
}

/** Copies everything again where that is due, one project after the other. */
export async function runStripeSyncIfDue(now = Date.now()): Promise<void> {
  for (const ref of projectsWithSecrets('stripe')) {
    if (busy.has(ref) || (nextLook.get(ref) ?? 0) > now) continue
    const saved = getIntegrationSecrets(ref, 'stripe')
    if (!saved) continue
    busy.add(ref)
    nextLook.set(ref, now + 10 * 60 * 1000)
    try {
      const stack = await getProjectStack(ref)
      if (stack.ref !== ref || isProjectStackPaused(ref)) continue
      await runWithProjectStack(stack, async () => {
        const { comment } = await readSchema()
        // Not there after a restore of an older backup, for example. Nothing is made here.
        if (parseSchemaComment(comment ?? undefined).status !== 'installed') return
        const engine = await engineOf(ref, saved.key)
        // The table belongs to the owner of the project, so it is read as them
        const { data, error } = await executeProjectSql<LastRun>({
          query: `SELECT closed_at, status FROM stripe.sync_runs WHERE account_id = $1 ORDER BY started_at DESC LIMIT 1`,
          parameters: [engine.accountId],
        })
        if (error) throw error
        if (isCopyDue(data?.[0], !!saved.webhook, now)) await copyEverything(engine)
      })
    } catch (error) {
      // A deleted project keeps its data for a week, and its key as long
      if (!(error instanceof ProjectRemovedError)) {
        console.error(`Stripe sync: copying for ${ref} failed: ${messageOf(error)}`)
      }
    } finally {
      busy.delete(ref)
    }
  }
}

/** Copies everything now, whenever the last time was. */
export async function syncStripeNow(): Promise<void> {
  const stack = currentStack()
  const { ref } = stack
  const saved = getIntegrationSecrets(ref, 'stripe')
  if (!saved) throw new SettingsError('Stripe is not connected to this project.', 409)
  if (busy.has(ref)) return
  busy.add(ref)
  void runWithProjectStack(stack, async () => {
    try {
      await copyEverything(await engineOf(ref, saved.key))
    } catch (error) {
      console.error(`Stripe sync: copying for ${ref} failed: ${messageOf(error)}`)
    } finally {
      busy.delete(ref)
    }
  })
}

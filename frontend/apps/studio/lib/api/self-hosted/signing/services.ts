// Puts the signing keys of a project to work in every service that signs or checks tokens,
// and asks each service whether it does.
//
// Everything here can run again at any time and only touches what differs.

import http from 'node:http'
import path from 'node:path'

import { giveCopiesKeys } from '../copies'
import {
  giveProjectKeys,
  projectAuthConfigDir,
  pushRemoteAuthConfig,
  syncGatewayKeys,
} from '../metadata'
import { SettingsError } from '../project-settings'
import { currentStack, projectContainerHost, type ProjectStack } from '../project-stack'
import { executeQuery } from '../query'
import { restoreRealtimeKeys } from '../realtime-config'
import { restartService } from '../service-config'
import { syncStorageService } from '../storage-config'
import { applyOwnKeys } from '../third-party-auth'
import {
  AUTH_KEYS_FILE,
  authKeysFile,
  NEEDS_UPDATE,
  realtimeStartsWith,
  writeKeyFile,
  writeProjectKeys,
} from './files'
import { signWithPair } from './pairs'
import { acceptedKeys, type Signing, type SigningKey } from './state'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Returns whether the file was different before. */
function writeAuthKeys(ref: string, signing: Signing): boolean {
  const dir = projectAuthConfigDir(ref)
  if (!dir) throw new SettingsError(NEEDS_UPDATE, 503)
  return writeKeyFile(path.join(dir, AUTH_KEYS_FILE), authKeysFile(signing))
}

/**
 * Auth starts to work with a changed file 5 seconds later. Which key it signs with cannot be
 * asked, so a step is over only after that.
 */
const AUTH_READS_AFTER_MS = 8000

async function reloadDataApi() {
  const { error } = await executeQuery({ query: `NOTIFY pgrst, 'reload config'` })
  if (error) throw error
}

const DATA_API_FILES = ['data-api', 'data-api.conf']
const changesDataApi = (changed: string[]) => changed.some((name) => DATA_API_FILES.includes(name))

/** The services of the default project. All but Storage and Realtime take the keys at once. */
async function applyToDefault(signing: Signing) {
  const startedWith = realtimeStartsWith()
  const changed = writeProjectKeys(signing)
  if (changesDataApi(changed)) await reloadDataApi()
  await syncStorageService()
  if (realtimeStartsWith() !== startedWith) await restartService('realtime')
  await realtimeWithKeys(signing)
}

/** Realtime may just have been started again, and takes a while to answer. */
async function realtimeWithKeys(signing: Signing, seconds = 90) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    try {
      await restoreRealtimeKeys(signing)
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(1500)
    }
  }
}

async function applyToProject(stack: ProjectStack, signing: Signing) {
  await syncStorageService()
  await giveProjectKeys(stack.ref)
}

/**
 * Older versions put the secret into the settings of the database, and it stays there while the
 * project's own SQL reads it (read-only-access.ts). That SQL signs tokens with it, so it has to
 * be the one in use. A database without the setting does not get one.
 */
async function changeSecretInDatabase(signing: Signing) {
  const secret = Buffer.from(signing.current.secret).toString('base64')
  const { error } = await executeQuery({
    // In a DO block, so that the secret is in no statement that the database writes down
    query: `
      DO $socket$
      DECLARE
        wanted text := convert_from(decode('${secret}', 'base64'), 'utf8');
        found record;
      BEGIN
        FOR found IN
          SELECT d.datname, r.rolname
          FROM pg_catalog.pg_db_role_setting s
          LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
          LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.setrole,
          unnest(s.setconfig) AS setting
          WHERE setting LIKE 'app.settings.jwt\\_secret=%'
            AND setting <> 'app.settings.jwt_secret=' || wanted
            AND (s.setdatabase = 0 OR d.datname = current_database())
        LOOP
          EXECUTE CASE
            WHEN found.rolname IS NULL THEN format('ALTER DATABASE %I', found.datname)
            WHEN found.datname IS NULL THEN format('ALTER ROLE %I', found.rolname)
            ELSE format('ALTER ROLE %I IN DATABASE %I', found.rolname, found.datname)
          END || format(' SET "app.settings.jwt_secret" TO %L', wanted);
        END LOOP;
      END
      $socket$
    `,
  })
  if (error) throw error
}

/** Brings the current project's services to these keys. */
export async function applyKeys(signing: Signing): Promise<void> {
  const stack = currentStack()
  const wait = writeAuthKeys(stack.ref, signing) || stack.serverId ? AUTH_READS_AFTER_MS : 0
  if (stack.kind === 'stack' && stack.serverId)
    await pushRemoteAuthConfig(stack.ref, stack.serverId)
  const authHasIt = sleep(wait)
  if (stack.kind === 'default') await applyToDefault(signing)
  else await applyToProject(stack, signing)
  await applyOwnKeys()
  await changeSecretInDatabase(signing)
  await giveCopiesKeys(stack, signing)
  await syncGatewayKeys()
  await authHasIt
}

/** Realtime and the list of sign-in providers keep the keys in a database, which has backups. */
async function putBack(signing: Signing) {
  const { kind, services, serverId } = currentStack()
  await applyOwnKeys()
  if (kind !== 'default' && (!services.realtime || serverId)) return false
  return restoreRealtimeKeys(signing).catch(() => false)
}

/**
 * What a restart or a restored backup can undo. Realtime writes the default project's settings
 * again when it starts, and knows nothing of the list of keys then. The files are looked at
 * too, in case their volume was lost.
 * @returns whether anything was put back
 */
export async function keepKeys(signing: Signing): Promise<boolean> {
  if (currentStack().kind !== 'default') return putBack(signing)
  const startedWith = realtimeStartsWith()
  const changed = writeProjectKeys(signing)
  writeAuthKeys('default', signing)
  if (changesDataApi(changed)) await reloadDataApi()
  if (realtimeStartsWith() !== startedWith) await restartService('realtime')
  return (await putBack(signing)) || changed.length > 0
}

// ---------------------------------------------------------------------------
// Asking the services
// ---------------------------------------------------------------------------

type Probe = { label: string; url: string; method?: string; host?: string; body?: string }

/**
 * One request per service that only a service key may make, straight at the service: what the
 * gateway lets through says nothing about them.
 */
function probesOf(stack: ProjectStack): Probe[] {
  const own = stack.kind === 'stack'
  const host = (role: 'auth' | 'rest' | 'storage') =>
    own ? projectContainerHost(stack.ref, role) : role
  const probes: Probe[] = [
    { label: 'Auth', url: `http://${host('auth')}:9999/admin/users?per_page=1` },
    { label: 'The Data API', url: `http://${host('rest')}:3000/` },
    { label: 'Storage', url: `http://${host('storage')}:5000/bucket` },
  ]
  if (!own || (stack.services.realtime && !stack.serverId)) {
    probes.push({
      label: 'Realtime',
      url: 'http://realtime-dev.supabase-realtime:4000/api/broadcast',
      method: 'POST',
      host: `${own ? stack.ref : 'realtime-dev'}.supabase-realtime`,
      // Nothing to send: a token that is taken gets a complaint about that
      body: '{"messages":[]}',
    })
  }
  return probes
}

function statusOf(probe: Probe, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      probe.url,
      {
        method: probe.method ?? 'GET',
        headers: {
          apikey: token,
          Authorization: `Bearer ${token}`,
          ...(probe.host ? { Host: probe.host } : {}),
          ...(probe.body
            ? { 'Content-Type': 'application/json', 'Content-Length': probe.body.length }
            : {}),
        },
        timeout: 5000,
      },
      (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      }
    )
    request.on('timeout', () => request.destroy(new Error('no answer')))
    request.on('error', reject)
    request.end(probe.body)
  })
}

/** Storage answers 400 to a token it does not take, with the reason in its text. */
const isRefusal = (probe: Probe, status: number) =>
  status === 401 || status === 403 || (probe.label === 'Storage' && status === 400)

async function problemOf(probe: Probe, token: string, wanted: 'taken' | 'refused') {
  const status = await statusOf(probe, token).catch(() => 0)
  if (status === 0 || status >= 500) return `${probe.label} does not answer.`
  const refused = isRefusal(probe, status)
  if (wanted === 'taken') return refused ? `${probe.label} does not take the key.` : null
  return refused ? null : `${probe.label} still takes the old key.`
}

/**
 * Asks every service of the current project with each key. Services take a few seconds to read
 * new keys, so a wrong answer is asked again for a while.
 * @returns what is wrong, or null
 */
export async function keysProblem(
  signing: Signing,
  ended?: SigningKey,
  seconds = 60
): Promise<string | null> {
  const deadline = Date.now() + seconds * 1000
  const probes = probesOf(currentStack())
  const now = Math.floor(Date.now() / 1000)
  const { pair, next } = signing.pairs ?? {}
  const taken = [
    ...acceptedKeys(signing).map((key) => key.serviceKey),
    // What a service answers to this one, it answers to the tokens of people with it as well
    ...[pair, next].flatMap((item) =>
      item
        ? [signWithPair({ role: 'service_role', iss: 'supabase', iat: now, exp: now + 300 }, item)]
        : []
    ),
  ]
  for (;;) {
    const answers = await Promise.all(
      probes.flatMap((probe) => [
        ...taken.map((token) => problemOf(probe, token, 'taken')),
        ...(ended ? [problemOf(probe, ended.serviceKey, 'refused')] : []),
      ])
    )
    const problem = answers.find((answer) => answer !== null) ?? null
    if (!problem || Date.now() > deadline) return problem
    await sleep(1500)
  }
}

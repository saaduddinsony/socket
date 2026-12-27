// Which stack a request talks to.
//
// The default project is the stack Socket was installed with. Every other project created
// since has containers of its own: database, Auth, Data API and storage. An API route runs
// inside `runWithProjectStack`, and everything it calls reads the addresses and keys of
// that project from `currentStack()` instead of the environment.

import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

import { constructHeaders } from '../apiHelpers'
import { POSTGRES_DATABASE, POSTGRES_HOST, POSTGRES_PASSWORD, POSTGRES_PORT } from './constants'
import type { Signing } from './signing/state'
import { readSigning } from './signing/store'

export type ProjectStackKind = 'default' | 'stack'

export type ProjectStack = {
  /** The internal ID: what the project's containers and volumes are named with */
  ref: string
  /** The ID in the project's public address. People can change it; `ref` stays. */
  publicId: string
  kind: ProjectStackKind
  postgresHost: string
  postgresPort: number
  postgresPassword: string
  postgresDatabase: string
  /** The gateway address of this project, as Studio reaches it */
  apiUrl: string
  /** The gateway address of this project, as its users reach it */
  publicUrl: string
  anonKey: string
  serviceKey: string
  jwtSecret: string
  /**
   * The other pair of first keys that is accepted while the project's signing secret is
   * being replaced, see signing/state.ts. Whoever checks a caller's key accepts these too.
   */
  otherKeys?: { anonKey: string; serviceKey: string }
  /**
   * The optional services switched on for this project (Realtime, image resizing, AI).
   * The default project has them from the server itself, so it lists none.
   */
  services: Record<string, boolean>
  /** The joined server this project's containers run on. Null: this server. */
  serverId: string | null
}

/** A project row that has a stack of its own */
export type StackProjectRow = {
  ref: string
  slug?: string | null
  stack_kind?: string | null
  db_password?: string | null
  jwt_secret?: string | null
  anon_key?: string | null
  service_role_key?: string | null
  services?: Record<string, boolean> | null
  server_id?: string | null
}

/** The joined server a project runs on, or null when it runs on this one. */
export const remoteServerOf = (project: { server_id?: string | null } | null | undefined) =>
  project?.server_id && project.server_id !== 'main' ? project.server_id : null

const storage = new AsyncLocalStorage<ProjectStack>()

const trimSlash = (value: string) => value.replace(/\/+$/, '')

export function defaultStack(): ProjectStack {
  // The keys from .env stay there for good. Once they were replaced, the ones in use are here.
  const signing = readSigning('default')
  return {
    ref: 'default',
    publicId: 'default',
    kind: 'default',
    postgresHost: POSTGRES_HOST,
    postgresPort: POSTGRES_PORT,
    postgresPassword: POSTGRES_PASSWORD,
    postgresDatabase: POSTGRES_DATABASE,
    apiUrl: trimSlash(process.env.SUPABASE_URL || ''),
    publicUrl: trimSlash(process.env.SUPABASE_PUBLIC_URL || ''),
    anonKey: signing?.current.anonKey || process.env.SUPABASE_ANON_KEY || '',
    serviceKey: signing?.current.serviceKey || process.env.SUPABASE_SERVICE_KEY || '',
    jwtSecret: signing?.current.secret || process.env.AUTH_JWT_SECRET || '',
    ...otherKeysOf(signing),
    services: {},
    serverId: null,
  }
}

const otherKeysOf = (signing: Signing | undefined): Pick<ProjectStack, 'otherKeys'> =>
  signing?.other
    ? { otherKeys: { anonKey: signing.other.anonKey, serviceKey: signing.other.serviceKey } }
    : {}

/** Whether a key someone sent is one of this project's first keys, and which one. */
export function firstKeyRole(
  stack: Pick<ProjectStack, 'anonKey' | 'serviceKey' | 'otherKeys'>,
  sent: (string | null | undefined)[]
): 'service' | 'anon' | null {
  const keys = sent.filter((key): key is string => typeof key === 'string' && key.length > 0)
  const isOneOf = (known: (string | undefined)[]) =>
    known.some((own) => !!own && keys.some((key) => sameText(key, own)))
  if (isOneOf([stack.serviceKey, stack.otherKeys?.serviceKey])) return 'service'
  return isOneOf([stack.anonKey, stack.otherKeys?.anonKey]) ? 'anon' : null
}

/** Without telling through the time it takes how much of a key was right */
function sameText(a: string, b: string) {
  const digest = (text: string) => crypto.createHash('sha256').update(text).digest()
  return crypto.timingSafeEqual(digest(a), digest(b))
}

export const projectContainerHost = (ref: string, role: 'db' | 'auth' | 'rest' | 'storage') =>
  `socket-${ref}-${role}`

export function hasOwnStack(project: StackProjectRow | null | undefined): boolean {
  return (
    !!project &&
    project.ref !== 'default' &&
    project.stack_kind === 'stack' &&
    !!project.db_password &&
    !!project.jwt_secret &&
    !!project.anon_key &&
    !!project.service_role_key
  )
}

export function stackOfProject(project: StackProjectRow): ProjectStack {
  const base = defaultStack()
  if (!hasOwnStack(project)) return base
  const publicId = project.slug || project.ref
  return {
    ref: project.ref,
    publicId,
    kind: 'stack',
    postgresHost: projectContainerHost(project.ref, 'db'),
    postgresPort: 5432,
    postgresPassword: project.db_password!,
    postgresDatabase: base.postgresDatabase,
    apiUrl: `${base.apiUrl}/projects/${project.ref}`,
    publicUrl: `${base.publicUrl}/projects/${publicId}`,
    anonKey: project.anon_key!,
    serviceKey: project.service_role_key!,
    jwtSecret: project.jwt_secret!,
    ...otherKeysOf(readSigning(project.ref)),
    services: project.services ?? {},
    // The address stays the same: a relay on this server answers under the project's names
    serverId: remoteServerOf(project),
  }
}

/** The stack of the project this request is about. Outside a request: the default stack. */
export function currentStack(): ProjectStack {
  return storage.getStore() ?? defaultStack()
}

/** The ref of the project this request is about when it has its own stack, otherwise nothing. */
export function ownStackRef(): string | undefined {
  const stack = currentStack()
  return stack.kind === 'stack' ? stack.ref : undefined
}

export function runWithProjectStack<T>(stack: ProjectStack, fn: () => T): T {
  return storage.run(stack, fn)
}

/** Socket's own tables live in the default database, whatever project a request is about. */
export function runWithDefaultStack<T>(fn: () => T): T {
  return storage.run(defaultStack(), fn)
}

/**
 * What used to be read from `process.env`, for the project of the current request.
 * Read it inside a handler, never at module level.
 */
export function stackEnv() {
  const stack = currentStack()
  // An unset value stays undefined, as in `process.env`, so that `??` fallbacks keep working
  const value = (text: string): string | undefined => text || undefined
  return {
    SUPABASE_URL: value(stack.apiUrl),
    SUPABASE_PUBLIC_URL: value(stack.publicUrl),
    SUPABASE_ANON_KEY: value(stack.anonKey),
    SUPABASE_SERVICE_KEY: value(stack.serviceKey),
    AUTH_JWT_SECRET: value(stack.jwtSecret),
    POSTGRES_PASSWORD: value(stack.postgresPassword),
  }
}

/** The public host of the current project's API, with its path: what clients put after `https://`. */
export function stackEndpoint(stack: ProjectStack = currentStack()) {
  const fallback = new URL(process.env.SUPABASE_PUBLIC_URL || 'http://localhost:8000')
  if (stack.kind === 'default') return fallback.host
  return `${fallback.host}/projects/${stack.publicId}`
}

export function stackRestUrl(stack: ProjectStack = currentStack()) {
  const fallback = new URL(process.env.SUPABASE_PUBLIC_URL || 'http://localhost:8000')
  return `${fallback.protocol}//${stackEndpoint(stack)}/rest/v1/`
}

export function stackConnectionString(
  user: string,
  stack: ProjectStack = currentStack(),
  password = stack.postgresPassword
) {
  return `postgresql://${user}:${password}@${stack.postgresHost}:${stack.postgresPort}/${stack.postgresDatabase}`
}

/**
 * Headers for a request to the shared database tools service. They name the project's database
 * and the role to work as.
 */
export function constructPgMetaHeaders(
  headers: { [prop: string]: any },
  encrypt: (value: string) => string,
  user: string
) {
  const stack = currentStack()
  return constructHeaders({
    ...headers,
    'x-connection-encrypted': encrypt(stackConnectionString(user, stack)),
  })
}

// ---------------------------------------------------------------------------
// The project helper service
// ---------------------------------------------------------------------------

/** The token of servers whose compose file has no volume for the helper's own secret yet. */
export function provisionerToken(jwtSecret: string) {
  return crypto.createHash('sha256').update(`socket-provisioner:${jwtSecret}`).digest('hex')
}

/**
 * What Studio shows the helper. With SOCKET_PROVISIONER_TOKEN_FILE set, only the secret
 * that the helper wrote there counts: the JWT secret is readable from the database, so
 * it must not be enough to reach the service that controls Docker.
 */
export function provisionerSecret(
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const file = env.SOCKET_PROVISIONER_TOKEN_FILE
  if (file) {
    try {
      const secret = readFileSync(file, 'utf8').trim()
      return /^[0-9a-f]{64}$/.test(secret) ? secret : undefined
    } catch {
      return undefined
    }
  }
  return env.AUTH_JWT_SECRET ? provisionerToken(env.AUTH_JWT_SECRET) : undefined
}

export class ProvisionerError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

export const provisionerConfigured = () => !!process.env.SOCKET_PROVISIONER_URL

export async function callProvisioner<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const url = process.env.SOCKET_PROVISIONER_URL
  if (!url || (!process.env.SOCKET_PROVISIONER_TOKEN_FILE && !process.env.AUTH_JWT_SECRET)) {
    throw new ProvisionerError(
      503,
      'This server cannot run a stack per project yet. Update docker-compose.yml to the current release, which adds the provisioner service, and start it.'
    )
  }
  const secret = provisionerSecret()
  if (!secret) {
    throw new ProvisionerError(503, 'The project helper service has not started yet')
  }
  let response: Response
  try {
    response = await fetch(`${trimSlash(url)}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ProvisionerError(503, 'The project helper service is not running')
  }
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ProvisionerError(
      response.status,
      result?.error || `The project helper answered ${response.status}`
    )
  }
  return result as T
}

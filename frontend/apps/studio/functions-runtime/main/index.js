// The main service of Socket's functions runtime (supabase/edge-runtime).
//
// It answers every request to /functions/v1/<name>. It asks Studio which functions the
// project has, unpacks their files, checks the caller's token when the function asks
// for that, and hands the request to a worker that runs the function.
//
// A worker is a separate isolate. It gets the environment built in `workerEnv` and can
// read only its own folder: not this file, not this service's environment, not another
// function's files.

import {
  bearerOf,
  CORS,
  createLogShipper,
  isSafeFilePath,
  json,
  keysFrom,
  routeOf,
  shortHash,
  TokenError,
  verifyWithAny,
  versionFolder,
  workerEnv,
} from './lib.js'

const need = (name) => {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`${name} is not set`)
  return value
}
const number = (name, fallback) => {
  const value = Number(Deno.env.get(name))
  return Number.isFinite(value) && value > 0 ? value : fallback
}

const settings = {
  ref: Deno.env.get('SOCKET_PROJECT_REF') || 'default',
  // The project's gateway address as this container reaches it
  apiUrl: need('SOCKET_API_URL').replace(/\/+$/, ''),
  publicUrl: (Deno.env.get('SOCKET_PUBLIC_URL') || '').replace(/\/+$/, ''),
}
const ownKeys = {
  anonKey: need('SOCKET_ANON_KEY'),
  serviceKey: need('SOCKET_SERVICE_KEY'),
  jwtSecret: need('SOCKET_JWT_SECRET'),
  otherSecrets: Deno.env.get('SOCKET_OTHER_JWT_SECRETS'),
  publicKeys: Deno.env.get('SOCKET_JWT_PUBLIC_KEYS'),
}
const KEYS_FILE = Deno.env.get('SOCKET_KEYS_FILE')
/** The file is there once the first project's signing secret was replaced. */
async function readKeys() {
  let file = null
  if (KEYS_FILE) {
    try {
      file = await Deno.readTextFile(KEYS_FILE)
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error
    }
  }
  return keysFrom(ownKeys, file)
}
let keys = await readKeys()
const ROOT = Deno.env.get('SOCKET_FUNCTIONS_DIR') || '/work'
const MEMORY_MB = number('SOCKET_FUNCTIONS_MEMORY_MB', 256)
const TIMEOUT_MS = number('SOCKET_FUNCTIONS_TIMEOUT_SECONDS', 150) * 1000
const CHECK_EVERY_MS = 2000

const studio = (path, init = {}) =>
  fetch(`${settings.apiUrl}/socket/v1/admin/functions/${path}`, {
    ...init,
    headers: {
      apikey: keys.serviceKey,
      Authorization: `Bearer ${keys.serviceKey}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
    signal: AbortSignal.timeout(10_000),
  })

const logs = createLogShipper({
  send: async (lines) => {
    const response = await studio('logs', { method: 'POST', body: JSON.stringify({ lines }) })
    await response.body?.cancel()
    if (!response.ok) throw new Error(`Studio answered ${response.status}`)
  },
})

/** @type {{etag: string, secrets: Record<string, string>, functions: Map<string, any>} | null} */
let state = null
let checkedAt = 0
let checking = null

async function unpack(fn, stamp) {
  const folder = versionFolder(ROOT, fn.slug, fn.version, stamp)
  try {
    await Deno.stat(`${folder}/.ready`)
    return folder
  } catch {
    // not unpacked yet
  }
  for (const [path, content] of Object.entries(fn.files ?? {})) {
    if (!isSafeFilePath(path) || typeof content !== 'string') continue
    const target = `${folder}/${path}`
    await Deno.mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true })
    await Deno.writeTextFile(target, content)
  }
  await Deno.writeTextFile(`${folder}/.ready`, '')
  return folder
}

async function removeOldVersions(functions) {
  const keep = new Map([...functions.values()].map((fn) => [fn.slug, fn.folder]))
  try {
    for await (const entry of Deno.readDir(ROOT)) {
      if (!entry.isDirectory) continue
      if (!keep.has(entry.name)) {
        await Deno.remove(`${ROOT}/${entry.name}`, { recursive: true }).catch(() => {})
        continue
      }
      for await (const version of Deno.readDir(`${ROOT}/${entry.name}`)) {
        const path = `${ROOT}/${entry.name}/${version.name}`
        if (path !== keep.get(entry.name))
          await Deno.remove(path, { recursive: true }).catch(() => {})
      }
    }
  } catch {
    // An old folder left behind costs disk space only
  }
}

async function load() {
  keys = await readKeys()
  const response = await studio('runtime', {
    headers: state?.keyInUse === keys.serviceKey ? { 'If-None-Match': state.etag } : {},
  })
  if (response.status === 304) {
    await response.body?.cancel()
    return
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Studio answered ${response.status}`)
  }
  const document = await response.json()
  // A change of a secret must reach running functions, so it also means a new folder
  const secretsStamp = await shortHash(
    JSON.stringify([document.secrets ?? {}, keys.anonKey, keys.serviceKey])
  )
  const functions = new Map()
  for (const fn of document.functions ?? []) {
    if (!routeOf(`/${fn.slug}`)) continue
    const folder = await unpack(fn, secretsStamp)
    functions.set(fn.slug, {
      slug: fn.slug,
      version: fn.version,
      verifyJwt: fn.verify_jwt !== false,
      entrypoint: isSafeFilePath(fn.entrypoint) ? fn.entrypoint : 'index.ts',
      folder,
    })
  }
  state = {
    etag: document.etag,
    keyInUse: keys.serviceKey,
    secrets: document.secrets ?? {},
    functions,
  }
  removeOldVersions(functions)
}

/** Asks Studio at most every two seconds, and never twice at once */
async function refresh() {
  if (Date.now() - checkedAt < CHECK_EVERY_MS) return
  if (!checking) {
    checking = load()
      .then(() => {
        checkedAt = Date.now()
      })
      .catch((error) => {
        // Studio restarting must not stop functions that are already loaded
        console.error(`Could not ask Studio for the functions: ${error.message}`)
        if (state) checkedAt = Date.now()
      })
      .finally(() => {
        checking = null
      })
  }
  await checking
}

async function handle(request) {
  const url = new URL(request.url)
  if (url.pathname === '/_internal/health') {
    return json(200, { status: 'ok', project: settings.ref, loaded: state !== null })
  }

  const route = routeOf(url.pathname)
  if (!route)
    return json(404, { code: 'NOT_FOUND', message: 'Name a function: /functions/v1/<name>' }, CORS)

  await refresh()
  if (!state) {
    return json(
      503,
      { code: 'BOOT_ERROR', message: 'The functions service is still starting' },
      CORS
    )
  }
  const fn = state.functions.get(route.slug)
  if (!fn) {
    return json(404, { code: 'NOT_FOUND', message: `There is no function "${route.slug}"` }, CORS)
  }

  // A browser's preflight request carries no token, the function answers it itself
  if (fn.verifyJwt && request.method !== 'OPTIONS') {
    try {
      const token = bearerOf(request.headers)
      if (!token) throw new TokenError('Send a token: Authorization: Bearer <key or user token>')
      await verifyWithAny(token, keys.jwtSecrets, keys.publicKeys)
    } catch (error) {
      const message = error instanceof TokenError ? error.message : 'The token could not be checked'
      return json(401, { code: 'UNAUTHORIZED', message }, CORS)
    }
  }

  const worker = await EdgeRuntime.userWorkers.create({
    servicePath: fn.folder,
    maybeEntrypoint: `file://${fn.folder}/${fn.entrypoint}`,
    memoryLimitMb: MEMORY_MB,
    workerTimeoutMs: TIMEOUT_MS,
    noModuleCache: false,
    forceCreate: false,
    envVars: workerEnv({ ...settings, ...keys }, state.secrets),
  })
  return shielded(await worker.fetch(request))
}

/**
 * The API often shares its address with the dashboard. A function that answers with a
 * web page must not run scripts with the rights of someone signed in to the dashboard,
 * so a browser is told to show every answer as a document without an origin or scripts.
 * Calls from code (fetch, supabase-js) are not affected.
 */
function shielded(response) {
  if (response.status === 101) return response
  const headers = new Headers(response.headers)
  headers.set(
    'Content-Security-Policy',
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"
  )
  headers.set('X-Content-Type-Options', 'nosniff')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

Deno.serve(async (request) => {
  const started = Date.now()
  const url = new URL(request.url)
  const route = routeOf(url.pathname)
  let response
  try {
    response = await handle(request)
  } catch (error) {
    const message = String(error?.message ?? error)
    console.error(`${route?.slug ?? url.pathname}: ${message}`)
    response = json(
      500,
      {
        code: /boot error/i.test(message) ? 'BOOT_ERROR' : 'WORKER_ERROR',
        message: /boot error/i.test(message)
          ? 'The function could not start. Its log has the reason.'
          : 'The function failed. Its log has the reason.',
      },
      CORS
    )
    if (route && !/boot error/i.test(message))
      logs.push({
        slug: route.slug,
        kind: 'error',
        level: 'error',
        message,
        at: new Date().toISOString(),
      })
  }
  if (route && state?.functions.has(route.slug)) {
    logs.push({
      slug: route.slug,
      kind: 'request',
      level: response.status >= 500 ? 'error' : response.status >= 400 ? 'warning' : 'info',
      message: `${request.method} ${url.pathname.slice(route.slug.length + 1) || '/'}`,
      status: response.status,
      duration_ms: Date.now() - started,
      at: new Date(started).toISOString(),
    })
  }
  return response
})

// Have the functions ready before the first request, and keep trying while Studio starts.
// After that a request that finds nothing loaded asks again by itself.
async function warmUp() {
  for (let attempt = 0; attempt < 60 && !state; attempt++) {
    await refresh()
    if (!state) await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}
warmUp()

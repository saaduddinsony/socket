import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

import { anonKey, serviceKey, url } from './env.mjs'

/**
 * An install that keeps no WebSocket open serves an add-on for supabase-js, which its apps use
 * for Realtime. The tests use it as an app would. SOCKET_REALTIME_NATIVE=1 leaves it out.
 */
async function realtimeAddOn() {
  if (process.env.SOCKET_REALTIME_NATIVE) return {}
  const response = await fetch(`${url}/realtime/v1/client.js`).catch(() => null)
  if (!response?.ok || !/javascript/.test(response.headers.get('content-type') ?? '')) return {}
  const code = Buffer.from(await response.text()).toString('base64')
  const { SocketTransport } = await import(`data:text/javascript;base64,${code}`)
  return { realtime: { transport: SocketTransport } }
}

const options = {
  auth: { persistSession: false, autoRefreshToken: false },
  ...(await realtimeAddOn()),
}

/** A client as a visitor's browser would make it. Each call is a separate session. */
export const anonClient = () => createClient(url, anonKey, options)

/** A client holding the service key, which passes row security. */
export const serviceClient = () => createClient(url, serviceKey, options)

export const uniqueEmail = (label = 'user') =>
  `conf-${label}-${randomUUID().slice(0, 12)}@conformance.test`

/**
 * Creates a confirmed user through the admin API and signs them in.
 * Works whether or not the install allows public signup.
 */
export async function createUser(label = 'user', extra = {}) {
  const admin = serviceClient()
  const email = uniqueEmail(label)
  const password = `pw-${randomUUID()}`
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    ...extra,
  })
  if (error) throw new Error(`Could not create a test user: ${error.message}`)

  const client = anonClient()
  const signIn = await client.auth.signInWithPassword({ email, password })
  if (signIn.error) throw new Error(`Could not sign the test user in: ${signIn.error.message}`)

  return { id: data.user.id, email, password, client, session: signIn.data.session }
}

export async function deleteUser(id) {
  if (!id) return
  await serviceClient().auth.admin.deleteUser(id)
}

/** Calls an address of the install directly, for the parts supabase-js has no method for. */
export async function call(path, { key = anonKey, token, method = 'GET', body, headers } = {}) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(key ? { apikey: key, Authorization: `Bearer ${token ?? key}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

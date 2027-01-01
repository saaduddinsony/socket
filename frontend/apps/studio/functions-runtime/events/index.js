// The events worker of Socket's functions runtime. It receives what the functions
// print and what happens to their workers, and sends it to Studio as log lines.

import { createLogShipper, keysFrom, slugOfServicePath } from '../main/lib.js'

const apiUrl = (Deno.env.get('SOCKET_API_URL') || '').replace(/\/+$/, '')
const ownKeys = {
  anonKey: Deno.env.get('SOCKET_ANON_KEY') || '',
  serviceKey: Deno.env.get('SOCKET_SERVICE_KEY') || '',
  jwtSecret: '',
}
/** The key in use now, which may be another one than this container was started with */
async function currentServiceKey() {
  const path = Deno.env.get('SOCKET_KEYS_FILE')
  const file = path ? await Deno.readTextFile(path).catch(() => null) : null
  return keysFrom(ownKeys, file).serviceKey
}
const ROOT = Deno.env.get('SOCKET_FUNCTIONS_DIR') || '/work'

const logs = createLogShipper({
  send: async (lines) => {
    const serviceKey = await currentServiceKey()
    const response = await fetch(`${apiUrl}/socket/v1/admin/functions/logs`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ lines }),
      signal: AbortSignal.timeout(10_000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error(`Studio answered ${response.status}`)
  },
})

const LEVELS = { Debug: 'debug', Info: 'info', Warning: 'warning', Error: 'error' }

function lineOf(data) {
  const event = data.event ?? {}
  switch (data.event_type) {
    case 'Log':
      return {
        kind: 'log',
        level: LEVELS[event.level] ?? 'info',
        message: String(event.msg ?? '').replace(/\n$/, ''),
      }
    case 'Boot':
      return { kind: 'boot', level: 'info', message: `Started in ${event.boot_time} ms` }
    case 'BootFailure':
      return {
        kind: 'error',
        level: 'error',
        message: String(event.msg ?? 'The function could not start'),
      }
    case 'UncaughtException':
      return {
        kind: 'error',
        level: 'error',
        message: String(event.exception ?? 'Uncaught exception'),
      }
    case 'Shutdown':
      return { kind: 'shutdown', level: 'info', message: `Stopped: ${event.reason ?? 'idle'}` }
    default:
      return null
  }
}

const events = new EventManager()
for await (const data of events) {
  if (!data) continue
  const slug = slugOfServicePath(ROOT, data.metadata?.service_path)
  const line = lineOf(data)
  if (!slug || !line) continue
  // Also on the container's own output, for `docker logs`
  console.log(`[${slug}] ${line.message}`)
  logs.push({
    ...line,
    slug,
    message: line.message.slice(0, 8000),
    execution_id: data.metadata?.execution_id,
    at: data.timestamp ?? new Date().toISOString(),
  })
}

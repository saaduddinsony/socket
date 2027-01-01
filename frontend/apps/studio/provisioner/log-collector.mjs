// Follows what every Socket container writes and hands it, with secrets removed, to the
// log store. It runs as a child of the project helper, which is the only service with
// access to Docker, so that nothing else has to be given that access. It only ever reads:
// the list of containers, a container's settings (to learn which values are secrets) and
// its output.

import http from 'node:http'

import { docker, inspectContainer } from './docker.mjs'
import {
  buildRecord,
  containerIdentity,
  DbStatementAssembler,
  knownSecretsPattern,
  LogStreamReader,
  secretValuesFromEnv,
} from './log-lines.mjs'

const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock'
const PREFIX = process.env.SOCKET_DEFAULT_PREFIX || 'default-'
const STORE = (process.env.SOCKET_LOGS_URL || '').replace(/\/+$/, '')
const HIDE_PERSONAL = /^(1|true|yes|on)$/i.test(process.env.SOCKET_LOG_HIDE_PERSONAL_DATA || '')
// The store's own output is left out: a line about a failed write would be written again
const SKIP = new Set(
  (process.env.SOCKET_LOG_SKIP_SERVICES || 'logs').split(',').map((name) => name.trim())
)

const SCAN_EVERY = 15_000
const FLUSH_EVERY = 2_000
const BATCH = 500
const MAX_WAITING = 20_000
const FIRST_LOOK_BACK = 60 * 60

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @type {Map<string, {request: import('node:http').ClientRequest, name: string}>} */
const following = new Map()
/** @type {Map<string, string>} container name -> time of the last line taken */
const lastSeen = new Map()
/** @type {Record<string, string>[]} */
let waiting = []
let dropped = 0
let known = null
const secrets = new Set()
/** The IDs people gave their projects, and the internal ones they lead to. The helper sends them. */
const aliases = new Map()
let aliasesKnown = false
process.on('message', (message) => {
  if (!Array.isArray(message?.aliases)) return
  aliases.clear()
  for (const [alias, ref] of message.aliases) aliases.set(alias, ref)
  aliasesKnown = true
})
/** Studio tells them within seconds. Waiting much longer would keep the gateway's lines away. */
const WAIT_FOR_ALIASES = 60_000
const startedAt = Date.now()

function storeRequest(method, path, body, contentType) {
  return new Promise((resolve, reject) => {
    const url = new URL(STORE + path)
    const request = http.request(
      url,
      {
        method,
        headers: body
          ? { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) }
          : {},
        timeout: 15_000,
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    request.on('timeout', () => request.destroy(new Error('The log store did not answer')))
    request.on('error', reject)
    if (body) request.write(body)
    request.end()
  })
}

let flushing = false

async function flush() {
  if (flushing) return
  flushing = true
  try {
    await flushWaiting()
  } finally {
    flushing = false
  }
}

async function flushWaiting() {
  while (waiting.length > 0) {
    const batch = waiting.slice(0, BATCH)
    const body = batch.map((record) => JSON.stringify(record)).join('\n') + '\n'
    const { status, text } = await storeRequest(
      'POST',
      '/insert/jsonline?_stream_fields=project,service&_msg_field=_msg&_time_field=_time',
      body,
      'application/stream+json'
    )
    if (status >= 300) throw new Error(`The log store answered ${status}: ${text.slice(0, 200)}`)
    waiting = waiting.slice(batch.length)
  }
}

function keep(record) {
  waiting.push(record)
  if (waiting.length > MAX_WAITING) {
    // The store has been away for a while. The newest lines are worth more than the oldest.
    dropped += waiting.length - MAX_WAITING
    waiting = waiting.slice(-MAX_WAITING)
  }
}

/** Where each container's lines ended before this process started, so none is taken twice. */
async function readPositions() {
  const query = '_time:2d | stats by (container) max(_time) as last'
  const { status, text } = await storeRequest(
    'POST',
    '/select/logsql/query',
    new URLSearchParams({ query }).toString(),
    'application/x-www-form-urlencoded'
  )
  if (status >= 300) throw new Error(`The log store answered ${status}`)
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row.container && row.last) lastSeen.set(row.container, row.last)
    } catch {
      // not a row
    }
  }
}

/** Docker's `since`: seconds with nanoseconds, one nanosecond after the last line taken. */
export function sinceAfter(time) {
  const match = /^(.*?)(?:\.(\d+))?Z$/.exec(time || '')
  const seconds = match ? Math.floor(Date.parse(`${match[1]}Z`) / 1000) : NaN
  if (!Number.isFinite(seconds)) return String(Math.floor(Date.now() / 1000) - FIRST_LOOK_BACK)
  const nanos = BigInt((match[2] || '').padEnd(9, '0').slice(0, 9)) + 1n
  const total = BigInt(seconds) * 1_000_000_000n + nanos
  return `${total / 1_000_000_000n}.${String(total % 1_000_000_000n).padStart(9, '0')}`
}

function follow(id, name, identity) {
  const since = lastSeen.has(name)
    ? sinceAfter(lastSeen.get(name))
    : String(Math.floor(Date.now() / 1000) - FIRST_LOOK_BACK)
  let previousLevel
  // The database service is read a statement at a time, so a secret split over
  // several lines or named on a different line from its value is still removed.
  const assembler = identity.service === 'db' ? new DbStatementAssembler() : null
  const emit = ({ stream, time, line }) => {
    const record = buildRecord({
      line,
      time,
      stream,
      previousLevel,
      service: identity.service,
      project: identity.project,
      options: { known, hidePersonal: HIDE_PERSONAL, aliases },
    })
    if (!record) return
    previousLevel = record.level
    record.container = name
    // Marked seen only once a line is kept, so a line still held back in the
    // assembler is read again after a restart rather than skipped.
    lastSeen.set(name, record._time)
    keep(record)
  }
  let idleTimer
  const flushAssembler = () => {
    clearTimeout(idleTimer)
    if (assembler) for (const ready of assembler.flush()) emit(ready)
  }
  // On a quiet database the last statement would otherwise wait for the next line.
  const IDLE_FLUSH_MS = 1500
  const scheduleIdleFlush = () => {
    if (!assembler) return
    clearTimeout(idleTimer)
    idleTimer = setTimeout(flushAssembler, IDLE_FLUSH_MS)
    idleTimer.unref?.()
  }
  const reader = new LogStreamReader((entry) => {
    if (assembler) {
      for (const ready of assembler.push(entry)) emit(ready)
      scheduleIdleFlush()
    } else {
      emit(entry)
    }
  })
  const request = http.request(
    {
      socketPath: SOCKET,
      method: 'GET',
      path: `/containers/${id}/logs?follow=1&stdout=1&stderr=1&timestamps=1&since=${since}`,
    },
    (response) => {
      if (response.statusCode !== 200) {
        // For example a container whose output Docker does not keep. Tried again at the next scan.
        response.resume()
        response.on('end', () => following.delete(id))
        return
      }
      response.on('data', (chunk) => {
        try {
          reader.push(chunk)
        } catch (error) {
          console.error(`Log collector: could not read a line of ${name}: ${error.message}`)
        }
      })
      response.on('end', () => {
        flushAssembler()
        following.delete(id)
      })
      response.on('error', () => {
        flushAssembler()
        following.delete(id)
      })
    }
  )
  request.on('error', () => following.delete(id))
  request.end()
  following.set(id, { request, name })
}

async function scan() {
  const { data } = await docker('GET', '/containers/json')
  const running = new Set()
  for (const container of data || []) {
    const name = (container.Names?.[0] || '').replace(/^\//, '')
    const identity = containerIdentity(name, PREFIX)
    if (!identity || SKIP.has(identity.service)) continue
    running.add(container.Id)
    if (following.has(container.Id)) continue
    // The gateway's lines are filed by project, so they are read once the projects are known
    if (identity.service === 'kong' && !aliasesKnown && Date.now() - startedAt < WAIT_FOR_ALIASES) {
      continue
    }
    // Learn this container's secrets before its first line is read
    const info = await inspectContainer(container.Id)
    const before = secrets.size
    for (const value of secretValuesFromEnv(info?.Config?.Env)) secrets.add(value)
    if (secrets.size !== before) known = knownSecretsPattern(secrets)
    follow(container.Id, name, identity)
  }
  for (const [id, entry] of following) {
    if (!running.has(id)) {
      entry.request.destroy()
      following.delete(id)
    }
  }
}

export async function runCollector() {
  if (!STORE) {
    console.log('Log collector: no log store is set (SOCKET_LOGS_URL), nothing to do')
    return
  }
  for (;;) {
    try {
      await readPositions()
      break
    } catch {
      await sleep(5000)
    }
  }
  console.log(`Log collector: sending container output to ${STORE}`)

  let failing = false
  setInterval(() => {
    flush().then(
      () => {
        if (failing || dropped) {
          console.log(
            `Log collector: the log store is back${dropped ? `, ${dropped} lines were dropped while it was away` : ''}`
          )
        }
        failing = false
        dropped = 0
      },
      (error) => {
        if (!failing) console.error(`Log collector: ${error.message}`)
        failing = true
      }
    )
  }, FLUSH_EVERY)

  for (;;) {
    try {
      await scan()
    } catch (error) {
      console.error(`Log collector: could not list the containers: ${error.message}`)
    }
    await sleep(SCAN_EVERY)
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runCollector()
}

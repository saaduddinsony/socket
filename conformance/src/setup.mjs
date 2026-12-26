// Loads the test project into the install before any test runs.

import { readFile } from 'node:fs/promises'
import pg from 'pg'

import { call, serviceClient } from './clients.mjs'
import { databaseUrl, serviceKey } from './env.mjs'

const fixture = new URL('../fixture/schema/postgres.sql', import.meta.url)

async function applySchema(sql) {
  const viaApi = await call('/socket/v1/admin/schema/apply', {
    key: serviceKey,
    method: 'POST',
    body: { sql },
  })
  if (viaApi.status === 200) return 'admin API'
  if (viaApi.status !== 404 && viaApi.status !== 401 && viaApi.status !== 405) {
    throw new Error(
      `The admin API refused the test project (${viaApi.status}): ${viaApi.text.slice(0, 400)}`
    )
  }
  if (!databaseUrl) {
    throw new Error(
      'This install has no admin API to load the test project through. Set SOCKET_DB_URL to its Postgres address to load it directly.'
    )
  }
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
  return 'database connection'
}

async function resetBuckets() {
  const admin = serviceClient()
  for (const bucket of ['conf-public', 'conf-private', 'conf-scratch']) {
    await admin.storage.emptyBucket(bucket)
    await admin.storage.deleteBucket(bucket)
  }
  const created = [
    await admin.storage.createBucket('conf-public', { public: true }),
    await admin.storage.createBucket('conf-private', { public: false }),
  ]
  for (const { error } of created) {
    if (error) throw new Error(`Could not create a test bucket: ${error.message}`)
  }
}

async function waitForSchema() {
  // The Data API reads the schema again after a change, which takes a moment
  const admin = serviceClient()
  let lastError
  for (let attempt = 0; attempt < 40; attempt++) {
    const { error } = await admin.from('conf_events').select('id').limit(1)
    const rpc = await admin.rpc('conf_add', { a: 1, b: 1 })
    if (!error && !rpc.error) return
    lastError = error ?? rpc.error
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`The Data API never showed the test project: ${lastError?.message}`)
}

async function removeLeftoverUsers() {
  const admin = serviceClient()
  const { data } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
  for (const user of data?.users ?? []) {
    if (user.email?.endsWith('@conformance.test')) await admin.auth.admin.deleteUser(user.id)
  }
}

export async function setup() {
  await removeLeftoverUsers()
  const how = await applySchema(await readFile(fixture, 'utf8'))
  await waitForSchema()
  await resetBuckets()
  console.log(`Test project loaded through the ${how}.`)
}

export async function teardown() {
  await removeLeftoverUsers()
}

// What webhooks, custom domains and copies keep in the database is worth nothing to someone
// who can only change the database. This runs with a real key, see server-keys.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const executeQuery = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ executeQuery }))
vi.mock('./metadata', () => ({
  projectSecretPurpose: (ref: string, column: string) => `project:${ref}:${column}`,
}))

import { getDomain, insertDomain, listDomains } from './custom-domains/store'
import { copyFunctions, createFunction, runtimeDocument, setSecrets } from './functions/store'
import {
  createEndpoint,
  openHeaders,
  openSigningSecret,
  updateEndpoint,
} from './platform-webhooks/store'
import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  markRecordsProtected,
  storeSecret,
} from './server-keys'

let dir: string
let answers: [RegExp, (parameters: any[]) => unknown[]][]
const on = (query: RegExp, answer: (parameters: any[]) => unknown[]) =>
  answers.unshift([query, answer])

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-features-'))
  answers = []
  vi.stubEnv('SOCKET_BACKUP_DIR', dir)
  vi.stubEnv('PG_META_CRYPTO_KEY', 'an-env-key-of-more-than-16-characters')
  executeQuery.mockImplementation(async ({ query, parameters = [] }: any) => ({
    data: answers.find(([pattern]) => pattern.test(query))?.[1](parameters) ?? [],
  }))
  forgetServerKeysForTests()
  await ensureServerKeys()
  markRecordsProtected(currentDatabaseMark())
})
afterEach(() => {
  forgetServerKeysForTests()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('webhook endpoints', () => {
  const owner = { scope: 'project', projectRef: 'shop' } as const
  const input = {
    url: 'https://api.example.com/hook',
    eventTypes: ['project.updated'],
    customHeaders: [{ key: 'X-Token', value: 'secret-value' }],
  }
  let row: any
  beforeEach(() => {
    on(/INSERT INTO _socket_metadata.platform_webhook_endpoints/, (given) => {
      const [project_ref, name, url, description, enabled, event_types, custom_headers, secret] =
        given
      row = { id: given[9], organization_id: null, project_ref, name, url, description }
      Object.assign(row, { enabled, event_types, custom_headers, secret, created_at: 0 })
      return [row]
    })
    on(/SELECT id, organization_id, project_ref, url, event_types, secret/, () => [row])
    on(/SET name = \$3/, (given) => {
      if (given[9] !== row.secret) return []
      row = { ...row, url: given[3], event_types: given[6], custom_headers: given[7] }
      row.secret = given[8]
      return [row]
    })
  })

  it('opens the secrets only for the address, events and project they were saved with', async () => {
    const { endpoint, signingSecret } = await createEndpoint(owner, input, 'me')
    expect(endpoint.customHeaders).toMatchObject([{ key: 'X-Token', value: 'secret-value' }])
    expect(JSON.stringify(row)).not.toMatch(/secret-value|whsec_/)
    expect(openSigningSecret(row)).toBe(signingSecret)
    for (const change of [
      { url: 'https://elsewhere.example.com/' },
      { project_ref: 'other' },
      { event_types: ['*'] },
      { id: 'another' },
    ]) {
      expect(openSigningSecret({ ...row, ...change })).toBeUndefined()
      expect(openHeaders({ ...row, ...change })).toEqual([])
    }
  })

  it('keeps the signing secret when the address changes in the dashboard', async () => {
    const { signingSecret } = await createEndpoint(owner, input, 'me')
    await updateEndpoint(owner, row.id, { ...input, url: 'https://new.example.com/' })
    expect(row.url).toBe('https://new.example.com/')
    expect(openSigningSecret(row)).toBe(signingSecret)
    expect(openHeaders(row)).toEqual(input.customHeaders)
  })
})

describe('custom domains', () => {
  it('believes only names that Studio wrote down, and opens the key of the project', async () => {
    let row: any
    on(/INSERT INTO _socket_metadata.custom_domains/, ([hostname, project_ref, , , signature]) => {
      row = { hostname, project_ref, signature }
      return [row]
    })
    on(/SELECT[^]*FROM _socket_metadata.custom_domains/, () => [row])
    await insertDomain('shop', 'api.shop.test', false)
    row.anon_key = storeSecret('the-key', 'project:shop:anon_key')
    expect(await getDomain('shop')).toMatchObject({ hostname: 'api.shop.test' })
    expect(await listDomains()).toMatchObject([{ project_ref: 'shop', anon_key: 'the-key' }])
    row = { ...row, project_ref: 'other' }
    expect(await listDomains()).toEqual([])
    row = { ...row, project_ref: 'shop', signature: null }
    expect(await getDomain('shop')).toBeNull()
  })
})

describe('functions of a copy', () => {
  it('run in the copy with their secrets, without what Studio did not save', async () => {
    const functions: any[] = []
    const secrets: any[] = []
    on(/FROM _socket_metadata.functions\s+WHERE project_ref = \$1( AND slug)?/, ([ref, slug]) =>
      functions.filter((row) => row.project_ref === ref && (!slug || row.slug === slug))
    )
    on(/SELECT name, value FROM _socket_metadata.function_secrets/, ([ref]) =>
      secrets.filter((row) => row.project_ref === ref)
    )
    on(/INSERT INTO _socket_metadata.functions \(/, (given) => {
      const [project_ref, slug, name, verify_jwt, entrypoint, files, signature] = given
      const row = { project_ref, slug, name, verify_jwt, entrypoint, signature, version: 1 }
      functions.push({ ...row, files: JSON.parse(files) })
      return [row]
    })
    on(/INSERT INTO _socket_metadata.function_secrets/, ([project_ref, rows]) => {
      secrets.push(...JSON.parse(rows).map((row: object) => ({ project_ref, ...row })))
      return []
    })
    on(/WITH code AS/, ([, project_ref, code, sealed]) => {
      functions.push(...JSON.parse(code).map((row: object) => ({ ...row, project_ref, version: 1 })))
      secrets.push(...JSON.parse(sealed).map((row: object) => ({ ...row, project_ref })))
      return []
    })

    await createFunction('shop', { slug: 'hello', files: { 'index.ts': 'Deno.serve(() => 1)' } })
    await setSecrets('shop', [{ name: 'TOKEN', value: 'secret-value' }])
    functions.push({ ...functions[0], slug: 'planted' })

    expect(await copyFunctions('shop', 'copy')).toBe(1)
    const document = await runtimeDocument('copy', 'etag')
    expect(document.functions.map((row) => row.slug)).toEqual(['hello'])
    expect(document.secrets).toEqual({ TOKEN: 'secret-value' })
    const schedules = executeQuery.mock.calls.find(([{ query }]) => /WITH code AS/.test(query))
    expect(schedules![0].query).toMatch(/SELECT \$2, slug, cron, body, FALSE/)
  })
})

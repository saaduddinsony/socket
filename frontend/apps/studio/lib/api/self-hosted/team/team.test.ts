import { describe, expect, it, vi } from 'vitest'

import { isPlainPath, needOf } from './access-rules'
import {
  actionName,
  auditLabel,
  isReadOnlySql,
  isRecordedRefusal,
  isRecordedRequest,
} from './audit'
import { hashPassword, passwordProblem, verifyPassword } from './passwords'
import { redactSecrets } from './redact'
import {
  base32Decode,
  base32Encode,
  hashRecoveryCode,
  looksLikeRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  totpCode,
  totpStep,
  totpUri,
} from './totp'

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false }))

describe('authenticator codes', () => {
  // The test secret and values of RFC 6238, appendix B
  const secret = base32Encode(Buffer.from('12345678901234567890'))

  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('gives the code of the standard at second %i', (seconds, code) => {
    expect(totpCode(secret, totpStep(seconds * 1000))).toBe(code)
  })

  it('reads a secret back as it was written', () => {
    const made = newTotpSecret()
    expect(made).toMatch(/^[A-Z2-7]{32}$/)
    expect(base32Encode(base32Decode(made))).toBe(made)
    expect(base32Decode('gezd gnbv-gy3t qojq').toString()).toBe('1234567890')
  })

  it('accepts the code of now and of the steps next to it, and nothing else', () => {
    const now = 1111111109 * 1000
    expect(matchTotp(secret, '081804', now)).toBe(totpStep(now))
    expect(matchTotp(secret, ' 081 804 ', now)).toBe(totpStep(now))
    expect(matchTotp(secret, '081804', now + 30_000)).toBe(totpStep(now))
    expect(matchTotp(secret, '081804', now - 30_000)).toBe(totpStep(now))
    expect(matchTotp(secret, '081804', now + 61_000)).toBeNull()
    expect(matchTotp(secret, '081805', now)).toBeNull()
    expect(matchTotp(secret, '81804', now)).toBeNull()
    expect(matchTotp(secret, 81804, now)).toBeNull()
    expect(matchTotp(secret, '', now)).toBeNull()
  })

  it('does not accept a code a second time', () => {
    const now = 1111111109 * 1000
    const step = matchTotp(secret, '081804', now)
    expect(matchTotp(secret, '081804', now, step)).toBeNull()
    expect(matchTotp(secret, '081804', now, (step as number) - 1)).toBe(step)
  })

  it('names the login in what the app scans', () => {
    expect(totpUri('ABC', 'a b@example.com')).toBe(
      'otpauth://totp/Socket%3Aa%20b%40example.com?secret=ABC&issuer=Socket&algorithm=SHA1&digits=6&period=30'
    )
  })

  it('makes ten different recovery codes that can be typed loosely', () => {
    const codes = newRecoveryCodes()
    expect(new Set(codes).size).toBe(10)
    expect(codes[0]).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/)
    expect(hashRecoveryCode(codes[0].toUpperCase().replace(/-/g, ' '))).toBe(
      hashRecoveryCode(codes[0])
    )
    expect(hashRecoveryCode(codes[0])).not.toBe(hashRecoveryCode(codes[1]))
    expect(looksLikeRecoveryCode(codes[0])).toBe(true)
    expect(looksLikeRecoveryCode('123456')).toBe(false)
    expect(looksLikeRecoveryCode(123456)).toBe(false)
  })
})

describe('passwords', () => {
  it('stores a password so that only the same one fits', async () => {
    const stored = await hashPassword('correct horse battery')
    expect(stored).toMatch(/^scrypt\$15\$[\w-]+\$[\w-]+$/)
    expect(stored).not.toContain('correct')
    expect(await verifyPassword('correct horse battery', stored)).toBe(true)
    expect(await verifyPassword('correct horse batterx', stored)).toBe(false)
    expect(await verifyPassword('', stored)).toBe(false)
    expect(await verifyPassword(undefined, stored)).toBe(false)
    // Two people with the same password do not get the same stored value
    expect(await hashPassword('correct horse battery')).not.toBe(stored)
  })

  it('never accepts anything for a login without a stored password', async () => {
    for (const stored of [null, undefined, '', 'plain', 'scrypt$15$$', 'scrypt$99$YQ$YQ']) {
      expect(await verifyPassword('anything at all', stored)).toBe(false)
      expect(await verifyPassword('', stored)).toBe(false)
    }
  })

  it('asks for ten characters', () => {
    expect(passwordProblem('123456789')).toContain('at least 10')
    expect(passwordProblem('1234567890')).toBeUndefined()
    expect(passwordProblem('x'.repeat(201))).toContain('at most')
    expect(passwordProblem(undefined)).toBeDefined()
  })
})

describe('what is recorded', () => {
  it.each([
    'select 1',
    '  -- a note\n SELECT * FROM users;',
    "select 'delete from users' as text",
    'with t as (select 1) select * from t',
    'show server_version',
    'explain select 1',
    'select 1; select 2;',
    'set search_path to public; select 1',
    '',
  ])('treats %j as only reading', (sql) => {
    expect(isReadOnlySql(sql)).toBe(true)
  })

  it.each([
    'delete from users',
    'select 1; drop table users',
    'with gone as (delete from users returning *) select * from gone',
    'WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x',
    'update users set admin = true',
    'create table t (id int)',
    'alter role postgres password $$x$$',
    "select setval('s', 1)",
    'select * into copy_of_users from users',
    'explain analyze delete from users',
    'grant all on t to anon',
    'truncate t',
    'call do_things()',
    'do $$ begin delete from t; end $$',
    "copy t to '/tmp/x'",
    'begin; delete from t; commit',
  ])('treats %j as a change', (sql) => {
    expect(isReadOnlySql(sql)).toBe(false)
  })

  it('does not take anything but text for a read', () => {
    expect(isReadOnlySql(undefined)).toBe(false)
    expect(isReadOnlySql({ query: 'select 1' })).toBe(false)
  })

  it('records changes, and leaves out reading and what the routes record themselves', () => {
    expect(isRecordedRequest('GET', '/api/platform/projects/default')).toBe(false)
    expect(isRecordedRequest('POST', '/project/default')).toBe(false)
    expect(isRecordedRequest('DELETE', '/api/platform/projects/default')).toBe(true)
    expect(isRecordedRequest('POST', '/api/platform/storage/default/buckets')).toBe(true)
    expect(isRecordedRequest('POST', '/api/platform/pg-meta/default/query')).toBe(false)
    expect(isRecordedRequest('POST', '/api/platform/telemetry/event')).toBe(false)
    expect(isRecordedRequest('POST', '/api/self-hosted/sign-in')).toBe(false)
    expect(isRecordedRequest('POST', '/api/self-hosted/two-step')).toBe(false)
    expect(isRecordedRequest('DELETE', '/api/platform/organizations/acme/members/abc')).toBe(false)
    expect(isRecordedRequest('POST', '/api/platform/organizations/acme/members/invitations')).toBe(
      false
    )
    expect(isRecordedRequest('POST', '/api/platform/storage/default/buckets/a/objects/list')).toBe(
      false
    )
  })

  it('records a refused change, but not the refused page loads of a read-only member', () => {
    expect(isRecordedRefusal('POST', '/api/platform/storage/default/buckets')).toBe(true)
    expect(isRecordedRefusal('DELETE', '/api/platform/organizations/acme/members/abc')).toBe(true)
    expect(isRecordedRefusal('POST', '/api/self-hosted/updates')).toBe(true)
    expect(isRecordedRefusal('POST', '/api/platform/pg-meta/default/query')).toBe(false)
    expect(isRecordedRefusal('GET', '/api/v1/projects/default/api-keys')).toBe(false)
    expect(isRecordedRefusal('POST', '/project/default')).toBe(false)
  })

  it.each([
    ['POST', '/api/platform/storage/default/buckets', 'storage.create'],
    ['DELETE', '/api/platform/projects/default', 'project.delete'],
    ['POST', '/api/platform/projects/default/pause', 'project.pause'],
    ['PATCH', '/api/platform/auth/default/config', 'auth.update'],
    ['POST', '/api/platform/organizations/acme/members/invitations', 'members.create'],
    ['DELETE', '/api/platform/organizations/acme', 'organization.delete'],
    ['POST', '/api/self-hosted/updates', 'updates.create'],
    ['POST', '/api/v1/projects/default/branches', 'branches.create'],
    ['POST', '/api/platform/profile/access-tokens', 'access-tokens.create'],
  ])('names %s %s as %s', (method, path, name) => {
    expect(actionName(method, path)).toBe(name)
  })
})

describe('how an entry reads in the list', () => {
  it.each([
    ['sign_in', {}, 'Signed in'],
    ['sign_in.failed', { login: 'ada' }, 'Sign-in failed for "ada"'],
    ['sign_in.failed', { step: 'code' }, 'Sign-in failed: wrong code'],
    ['member.invite', { member: 'a@b.c', role: 'Developer' }, 'Invited a@b.c as Developer'],
    ['member.role', { member: 'a@b.c', role: 'Owner' }, 'Made a@b.c Owner'],
    ['storage.create', {}, 'Added to storage'],
    ['auth.update', {}, 'Changed the sign-in settings of the project'],
    ['functions.delete', {}, 'Deleted from functions'],
    ['storage.create', { refused: 'no' }, 'Refused: added to storage'],
    ['something', {}, 'something'],
  ])('%s %o', (action, detail, label) => {
    expect(auditLabel(action, detail)).toBe(label)
  })
})

describe('what a read-only member is sent', () => {
  it('has no secret keys or passwords in it, at any depth', () => {
    const redacted = redactSecrets({
      name: 'Default Project',
      ref: 'default',
      jwt_secret: 'super-secret',
      db_pass: 'pw',
      app_config: { endpoint: 'localhost', db_schema: 'public' },
      service_api_keys: [
        { name: 'anon key', tags: 'anon', api_key: 'public-anon' },
        { name: 'service_role key', tags: 'service_role', api_key: 'secret-service' },
      ],
      autoApiService: { serviceApiKey: 'secret-service', defaultApiKey: 'public-anon' },
      nested: [{ connectionString: 'postgres://u:p@h/db', password: 'p', count: 3, on: true }],
    })
    expect(JSON.stringify(redacted)).not.toMatch(/super-secret|secret-service|postgres:\/\/|"pw"/)
    expect(redacted).toMatchObject({
      name: 'Default Project',
      ref: 'default',
      app_config: { endpoint: 'localhost', db_schema: 'public' },
      service_api_keys: [{ api_key: 'public-anon' }, { api_key: '' }],
      autoApiService: { defaultApiKey: 'public-anon' },
      nested: [{ count: 3, on: true }],
    })
  })

  it('leaves other values as they are', () => {
    expect(redactSecrets(null)).toBeNull()
    expect(redactSecrets([1, 'a', null])).toEqual([1, 'a', null])
    expect(redactSecrets('text')).toBe('text')
  })
})

describe('what a request needs', () => {
  it.each([
    ['GET', '/project/default/editor', { scope: 'signed-in' }],
    ['GET', '/_next/data/build/project/default.json', { scope: 'signed-in' }],
    ['POST', '/project/default', { scope: 'server', min: 1 }],
    ['GET', '/api/platform/projects', { scope: 'signed-in' }],
    ['POST', '/api/platform/projects', { scope: 'anywhere', min: 2 }],
    ['GET', '/api/platform/projects/abc', { scope: 'project', ref: 'abc', min: 4 }],
    ['PATCH', '/api/platform/projects/abc/', { scope: 'project', ref: 'abc', min: 2 }],
    ['GET', '/api/platform/projects/abc/settings', { scope: 'project', ref: 'abc', min: 4 }],
    ['GET', '/api/platform/projects/abc/connection', { scope: 'project', ref: 'abc', min: 3 }],
    ['GET', '/api/platform/database/abc/backups', { scope: 'project', ref: 'abc', min: 4 }],
    ['POST', '/api/platform/database/abc/backups', { scope: 'project', ref: 'abc', min: 3 }],
    ['GET', '/api/platform/database/abc/backups/x.dump', { scope: 'project', ref: 'abc', min: 2 }],
    [
      'DELETE',
      '/api/platform/database/abc/backups/x.dump',
      { scope: 'project', ref: 'abc', min: 2 },
    ],
    ['POST', '/api/platform/database/abc/import', { scope: 'project', ref: 'abc', min: 2 }],
    ['POST', '/api/platform/project-api/abc/agents', { scope: 'project', ref: 'abc', min: 3 }],
    ['POST', '/api/v1/projects/abc/compute/nodes', { scope: 'project', ref: 'abc', min: 2 }],
    ['POST', '/api/v1/projects/abc/compute/tasks', { scope: 'project', ref: 'abc', min: 2 }],
    ['GET', '/api/platform/props/project/abc/api', { scope: 'project', ref: 'abc', min: 3 }],
    [
      'GET',
      '/api/platform/organizations/acme/projects/abc/connection',
      { scope: 'project', ref: 'abc', min: 3 },
    ],
    ['GET', '/api/platform/organizations/acme', { scope: 'organization', slug: 'acme', min: 4 }],
    ['PATCH', '/api/platform/organizations/acme', { scope: 'organization', slug: 'acme', min: 1 }],
    [
      'GET',
      '/api/platform/organizations/acme/members',
      { scope: 'organization', slug: 'acme', min: 4 },
    ],
    [
      'GET',
      '/api/platform/organizations/acme/members/invitations',
      { scope: 'organization', slug: 'acme', min: 2 },
    ],
    [
      'DELETE',
      '/api/platform/organizations/acme/members/invitations/7',
      { scope: 'organization', slug: 'acme', min: 2 },
    ],
    ['GET', '/api/platform/profile', { scope: 'signed-in' }],
    ['PATCH', '/api/platform/profile', { scope: 'signed-in' }],
    ['GET', '/api/platform/profile/access-tokens', { scope: 'server', min: 1 }],
    ['POST', '/api/self-hosted/two-step', { scope: 'signed-in' }],
    ['POST', '/api/self-hosted/password', { scope: 'signed-in' }],
    ['GET', '/api/self-hosted/updates', { scope: 'signed-in' }],
    ['POST', '/api/self-hosted/oauth/authorize', { scope: 'server', min: 1 }],
    ['DELETE', '/api/self-hosted/oauth/connections', { scope: 'server', min: 1 }],
    ['POST', '/api/self-hosted/oauth/other', { scope: 'server', min: 1 }],
    ['POST', '/api/self-hosted/updates', { scope: 'server', min: 1 }],
    ['POST', '/api/ai/sql/generate-v4', { scope: 'anywhere', min: 3 }],
    ['PUT', '/api/anything/new', { scope: 'server', min: 1 }],
    ['GET', '/api/anything/new', { scope: 'server', min: 1 }],
  ])('%s %s', (method, path, need) => {
    expect(needOf(method, path)).toEqual(need)
  })
})

describe('other spellings of an address', () => {
  it.each([
    '/api/v1/projects/default/api-keys',
    '/project/default/editor/123',
    '/api/platform/storage/default/buckets/my%20bucket/objects',
    '/_next/data/build/project/%5Bref%5D.json',
    '/org/acme/team',
    '/api/platform/storage/default/buckets/100%25/objects',
    '/favicon/favicon.ico',
    '/.well-known/oauth-protected-resource',
    '/',
  ])('takes %s', (path) => {
    expect(isPlainPath(path)).toBe(true)
  })

  it.each([
    '/api/v1/projects/default/api%2Dkeys',
    '/api/v1/projects/default/api-key%73',
    '/api/v1/projects/default/api-key%53',
    '/api/v1//projects/default/api-keys',
    '//api/v1/projects/default/api-keys',
    '/api/v1/projects/default/./api-keys',
    '/api/v1/projects/default/x/../api-keys',
    '/api/v1/projects/default/..',
    '/api/v1/projects/default%2Fapi-keys',
    '/api/v1/projects/default/%2e%2e/api-keys',
    '/api/v1/projects/default/api-keys%',
    '/api/v1/projects/default/api-keys%2',
    '/api\\v1/projects/default/api-keys',
    '/api/v1/projects/default%5Capi-keys',
  ])('refuses %s', (path) => {
    expect(isPlainPath(path)).toBe(false)
  })
})

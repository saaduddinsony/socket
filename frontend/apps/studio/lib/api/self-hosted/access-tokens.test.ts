import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ACCESS_TOKEN_LEVELS,
  bearerToken,
  createAccessToken,
  generateAccessToken,
  grantAllows,
  hashAccessToken,
  InvalidAccessTokenRequestError,
  levelOfPermissions,
  looksLikeAccessToken,
  normalizeAccessTokenRequest,
  verifyAccessToken,
} from './access-tokens'

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }))

vi.mock('./query', () => ({ executeQuery }))
vi.mock('./metadata', () => ({ ensureMetadataSchema: vi.fn().mockResolvedValue(undefined) }))

// The shape the Supabase CLI insists on (apps/cli/src/auth/access-token.ts)
const CLI_TOKEN = /^sbp_(oauth_|v0_)?[a-f0-9]{40}$/
const OLD_TOKEN = `skt_${'ab'.repeat(32)}`

describe('access tokens', () => {
  beforeEach(() => {
    executeQuery.mockReset()
  })

  it('makes tokens the Supabase CLI accepts and never shows the hash', () => {
    const first = generateAccessToken()
    const second = generateAccessToken()
    expect(first.token).toMatch(CLI_TOKEN)
    expect(first.token).not.toBe(second.token)
    expect(first.hash).toBe(hashAccessToken(first.token))
    expect(first.hash).not.toContain(first.token.slice(4))
    expect(first.alias).not.toContain(first.token.slice(8, 40))
  })

  it('stores the hash and the permissions, not the token', async () => {
    executeQuery.mockResolvedValue({ data: [{ id: 7, name: 'ci' }], error: undefined })
    const created = await createAccessToken({
      name: ' ci ',
      access: 'write',
      project_refs: ['shop'],
    })

    const { query, parameters } = executeQuery.mock.calls[0][0]
    expect(query).toContain('token_hash')
    expect(parameters).not.toContain(created.token)
    expect(parameters).toContain(hashAccessToken(created.token))
    expect(parameters).toContainEqual(['shop'])
    expect(parameters).toContainEqual([...ACCESS_TOKEN_LEVELS.write])
    // Code from before permissions only trusts scope 'all'
    expect(parameters).not.toContain('all')
  })

  describe('what a create request may ask for', () => {
    it('is read only unless more is asked', () => {
      expect(normalizeAccessTokenRequest({ name: 'x' })).toEqual({
        name: 'x',
        permissions: ['projects_read', 'database_read'],
        projectRefs: null,
        expiresAt: null,
      })
    })

    it('takes a level or a list of permissions', () => {
      expect(normalizeAccessTokenRequest({ name: 'x', access: 'full' }).permissions).toEqual(
        ACCESS_TOKEN_LEVELS.full
      )
      expect(
        normalizeAccessTokenRequest({ name: 'x', permissions: ['database_write'] }).permissions
      ).toEqual(['projects_read', 'database_write'])
    })

    it.each([
      [{ name: '' }],
      [{ name: 'x', access: 'root' }],
      [{ name: 'x', permissions: ['everything'] }],
      [{ name: 'x', permissions: 'database_read' }],
      [{ name: 'x', project_refs: [] }],
      [{ name: 'x', project_refs: ['../x'] }],
      [{ name: 'x', project_refs: 'default' }],
      [{ name: 'x', expires_at: 'soon' }],
      [{ name: 'x', expires_at: '2020-01-01T00:00:00Z' }],
    ])('refuses %j', (input) => {
      expect(() => normalizeAccessTokenRequest(input)).toThrow(InvalidAccessTokenRequestError)
    })
  })

  describe('checking a token', () => {
    it('does not ask the database about something that is not a token', async () => {
      for (const token of [
        undefined,
        '',
        'wrong',
        'sbp_short',
        `sbp_${'G'.repeat(40)}`,
        "sbp_' or 1=1",
      ]) {
        expect(await verifyAccessToken(token)).toBeNull()
      }
      expect(executeQuery).not.toHaveBeenCalled()
      expect(looksLikeAccessToken(generateAccessToken().token)).toBe(true)
    })

    it('looks the token up by its hash and skips expired ones in the query', async () => {
      const { token } = generateAccessToken()
      executeQuery.mockResolvedValue({ data: [], error: undefined })
      expect(await verifyAccessToken(token)).toBeNull()

      const { query, parameters } = executeQuery.mock.calls[0][0]
      expect(parameters).toEqual([hashAccessToken(token)])
      expect(query).toMatch(/expires_at IS NULL OR expires_at > NOW\(\)/)
    })

    it('returns what a limited token allows', async () => {
      executeQuery.mockResolvedValue({
        data: [
          {
            id: 3,
            name: 'ci',
            scope: 'limited',
            project_refs: ['shop'],
            permissions: ['projects_read', 'database_read', 'made_up'],
          },
        ],
        error: undefined,
      })
      const grant = await verifyAccessToken(generateAccessToken().token)
      expect(grant).toEqual({
        id: 3,
        name: 'ci',
        projectRefs: ['shop'],
        permissions: ['projects_read', 'database_read'],
      })
      expect(grantAllows(grant!, 'database_read', 'shop')).toBe(true)
      expect(grantAllows(grant!, 'database_read', 'default')).toBe(false)
      expect(grantAllows(grant!, 'database_write', 'shop')).toBe(false)
      expect(grantAllows(grant!, 'api_keys_read', 'shop')).toBe(false)
    })

    it('keeps full access for a token from before permissions existed', async () => {
      executeQuery.mockResolvedValue({
        data: [{ id: 1, name: 'old', scope: 'all', project_refs: null, permissions: null }],
        error: undefined,
      })
      const grant = await verifyAccessToken(OLD_TOKEN)
      expect(grant?.projectRefs).toBeNull()
      expect(grant?.permissions).toEqual(ACCESS_TOKEN_LEVELS.full)
    })

    it('gives nothing to an old token that was never full access', async () => {
      executeQuery.mockResolvedValue({
        data: [{ id: 1, name: 'old', scope: 'V0', project_refs: null, permissions: null }],
        error: undefined,
      })
      expect(await verifyAccessToken(OLD_TOKEN)).toBeNull()
    })

    it('gives nothing when the database cannot be asked', async () => {
      executeQuery.mockResolvedValue({ data: undefined, error: new Error('down') })
      expect(await verifyAccessToken(OLD_TOKEN)).toBeNull()
    })
  })

  it('names a list of permissions in one word', () => {
    expect(levelOfPermissions(null)).toBe('full')
    expect(levelOfPermissions(['projects_read', 'database_read'])).toBe('read')
    expect(levelOfPermissions(['projects_read', 'database_write'])).toBe('write')
    expect(levelOfPermissions([...ACCESS_TOKEN_LEVELS.full])).toBe('full')
  })

  it('reads the token from the bearer header or the apikey header', () => {
    expect(bearerToken({ authorization: 'Bearer abc ' })).toBe('abc')
    expect(bearerToken({ authorization: 'Basic abc', apikey: 'key' })).toBe('key')
    expect(bearerToken({ 'x-api-key': ' key2 ' })).toBe('key2')
    expect(bearerToken({})).toBeUndefined()
  })
})

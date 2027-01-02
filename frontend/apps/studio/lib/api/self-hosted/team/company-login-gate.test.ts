import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ROLE } from './roles'

// Stand-ins for the query path, so the membership read and the gate are tested without a stack.
// Minimal factories (no importActual) so the real modules' browser import chain never loads here.
vi.mock('../query', () => ({ executeQuery: vi.fn() }))
vi.mock('../metadata', () => ({
  ensureMetadataSchema: vi.fn(async () => {}),
  getSocketOrganizationBySlug: vi.fn(),
  hashInvitationToken: vi.fn(),
}))
vi.mock('../project-stack', () => ({
  runWithDefaultStack: vi.fn((fn: () => unknown) => fn()),
}))
vi.mock('../organization-limits', () => ({ assertMemberPlace: vi.fn() }))
vi.mock('./records', () => ({
  // A row counts as genuine when its signature is the literal 'good'.
  memberIsGenuine: vi.fn((row: { signature?: string | null }) => row.signature === 'good'),
  accountIsGenuine: vi.fn(() => true),
  signAccount: vi.fn(),
  signMember: vi.fn(),
}))
vi.mock('../dashboard-signin/config', () => ({
  companyOwnerLoginsBlocked: vi.fn(() => true),
}))

import { getSocketOrganizationBySlug } from '../metadata'
import { executeQuery } from '../query'
import {
  assertMayBecomeOwner,
  changeMemberRole,
  companyLoginDecision,
  elevatedPasswordlessEmails,
  genuineMembershipsOf,
  startTwoStep,
  withOwnerChoiceLock,
} from './accounts'
import type { Caller } from './directory'

/** A dashboard_users row for getAccount; passwordless unless a hash is given. */
const accountRow = (over: Record<string, unknown> = {}) => ({
  id: 'user-1',
  email: 'person@acme.com',
  username: null,
  first_name: '',
  last_name: '',
  password_hash: null,
  totp_secret: null,
  totp_pending_secret: null,
  totp_enabled_at: null,
  totp_last_step: null,
  recovery_codes: [],
  last_sign_in_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  sessions_valid_from_ms: 0,
  signature: 'good',
  ...over,
})

const member = (organization_id: number, role_id: number, signature = 'good') => ({
  id: `m-${organization_id}-${role_id}`,
  organization_id,
  role_id,
  signature,
  gotrue_id: 'user-1',
  primary_email: 'person@acme.com',
  username: 'person',
  created_at: '2026-01-01T00:00:00.000Z',
  has_login: true,
  is_server_login: false,
  mfa_enabled: false,
})

describe('companyLoginDecision', () => {
  const base = { hasTwoStep: false, allowOwnerLogins: false }

  it('sends any account with two-step on to the password, whatever its role', () => {
    expect(companyLoginDecision({ ...base, hasTwoStep: true, memberships: [] }).outcome).toBe(
      'use_password'
    )
    // even an owner with the owner option turned on still finishes with the code
    const asOwner = companyLoginDecision({
      hasTwoStep: true,
      allowOwnerLogins: true,
      memberships: [{ organization_id: 1, role_id: ROLE.OWNER }],
    })
    expect(asOwner).toEqual({ outcome: 'use_password', reason: 'two_step' })
  })

  it('sends an administrator or owner in ANY organization to the password while the option is off', () => {
    // Read-only in the server organization, but Owner of another one they created.
    const out = companyLoginDecision({
      ...base,
      memberships: [
        { organization_id: 1, role_id: ROLE.READ_ONLY },
        { organization_id: 7, role_id: ROLE.OWNER },
      ],
    })
    expect(out).toEqual({ outcome: 'use_password', reason: 'elevated_role' })

    const adminElsewhere = companyLoginDecision({
      ...base,
      memberships: [{ organization_id: 9, role_id: ROLE.ADMINISTRATOR }],
    })
    expect(adminElsewhere.outcome).toBe('use_password')
  })

  it('lets an administrator or owner in when the owner option is on', () => {
    const out = companyLoginDecision({
      hasTwoStep: false,
      allowOwnerLogins: true,
      memberships: [{ organization_id: 1, role_id: ROLE.OWNER }],
    })
    expect(out).toEqual({ outcome: 'ok' })
  })

  it('keeps an existing server-organization member at their role', () => {
    const out = companyLoginDecision({
      ...base,
      memberships: [{ organization_id: 1, role_id: ROLE.DEVELOPER }],
    })
    expect(out).toEqual({ outcome: 'ok' })
  })

  it('adds the baseline for someone with no genuine membership, or none in the server org', () => {
    expect(companyLoginDecision({ ...base, memberships: [] }).outcome).toBe('add_baseline')
    // Developer of another organization, but nothing genuine in the server organization yet.
    expect(
      companyLoginDecision({
        ...base,
        memberships: [{ organization_id: 5, role_id: ROLE.DEVELOPER }],
      }).outcome
    ).toBe('add_baseline')
  })
})

describe('genuineMembershipsOf', () => {
  beforeEach(() => vi.mocked(executeQuery).mockReset())
  afterEach(() => vi.clearAllMocks())

  it('returns only the server-signed rows and drops a row Socket did not sign', async () => {
    vi.mocked(executeQuery).mockResolvedValueOnce({
      data: [member(1, ROLE.READ_ONLY, 'good'), member(7, ROLE.OWNER, 'forged')],
      error: null,
    } as never)
    const rows = await genuineMembershipsOf('user-1')
    // the forged Owner row is dropped, so it can never be read as an elevated role
    expect(rows).toEqual([{ organization_id: 1, role_id: ROLE.READ_ONLY }])
  })

  it('throws when the read fails, so the caller refuses rather than treating it as no membership', async () => {
    vi.mocked(executeQuery).mockResolvedValueOnce({ data: null, error: new Error('db down') } as never)
    await expect(genuineMembershipsOf('user-1')).rejects.toThrow('db down')
  })
})

// Passwordless logins (the ones company sign-in makes) must not enter a state that sends them at
// sign-in to a password they do not have. These guards keep anyone from being locked out.
describe('password guards for passwordless company logins', () => {
  beforeEach(() => vi.mocked(executeQuery).mockReset())
  afterEach(() => vi.clearAllMocks())

  it('startTwoStep refuses a login that has no password', async () => {
    vi.mocked(executeQuery).mockResolvedValueOnce({ data: [accountRow()], error: null } as never)
    await expect(startTwoStep('user-1')).rejects.toThrow(/no password/i)
  })

  it('assertMayBecomeOwner refuses a passwordless caller while owner logins are blocked', async () => {
    vi.mocked(executeQuery).mockResolvedValueOnce({ data: [accountRow()], error: null } as never)
    const caller: Caller = {
      id: 'user-1',
      email: 'person@acme.com',
      name: 'Person',
      isServerLogin: false,
      roles: new Map(),
    }
    await expect(assertMayBecomeOwner(caller)).rejects.toThrow(/no password/i)
  })

  it('elevatedPasswordlessEmails lists genuine passwordless admins/owners and drops forged rows', async () => {
    vi.mocked(executeQuery).mockResolvedValueOnce({
      data: [
        {
          id: 'm1',
          organization_id: 1,
          role_id: ROLE.ADMINISTRATOR,
          signature: 'good',
          gotrue_id: 'user-1',
          primary_email: 'admin@acme.com',
          username: 'admin',
          created_at: '2026-01-01T00:00:00.000Z',
          has_login: true,
          is_server_login: false,
          mfa_enabled: false,
          last_sign_in_at: null,
        },
        // A forged elevated row must not make the switch-off guard name a non-owner.
        { ...{ id: 'm2', organization_id: 7, role_id: ROLE.OWNER, signature: 'forged', gotrue_id: 'user-2', primary_email: 'forged@acme.com', username: 'x', created_at: '', has_login: true, is_server_login: false, mfa_enabled: false, last_sign_in_at: null } },
      ],
      error: null,
    } as never)
    expect(await elevatedPasswordlessEmails()).toEqual(['admin@acme.com'])
  })

  it('changeMemberRole refuses raising a passwordless member to administrator', async () => {
    vi.mocked(getSocketOrganizationBySlug).mockResolvedValueOnce({ id: 1, slug: 'acme' } as never)
    // First query: the member row (Read-only, genuine). Second: the member's passwordless account.
    vi.mocked(executeQuery)
      .mockResolvedValueOnce({
        data: [
          {
            id: 'm1',
            organization_id: 1,
            role_id: ROLE.READ_ONLY,
            signature: 'good',
            gotrue_id: 'user-1',
            primary_email: 'person@acme.com',
            username: 'person',
            created_at: '2026-01-01T00:00:00.000Z',
            has_login: true,
            is_server_login: false,
            mfa_enabled: false,
            last_sign_in_at: null,
          },
        ],
        error: null,
      } as never)
      .mockResolvedValueOnce({ data: [accountRow()], error: null } as never)

    const owner: Caller = {
      id: 'owner-1',
      email: 'owner@acme.com',
      name: 'Owner',
      isServerLogin: false,
      roles: new Map([[1, ROLE.OWNER]]),
    }
    await expect(
      changeMemberRole(owner, 'acme', 'user-1', ROLE.ADMINISTRATOR)
    ).rejects.toThrow(/no password/i)
  })
})

describe('owner-choice serialization: raising a role vs turning owner logins off', () => {
  it('runs guarded sections strictly one at a time', async () => {
    let active = 0
    let maxActive = 0
    const task = () =>
      withOwnerChoiceLock(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 1))
        active -= 1
        return true
      })
    const results = await Promise.all(Array.from({ length: 12 }, task))
    expect(results).toHaveLength(12)
    expect(maxActive).toBe(1)
  })

  it('a rejection in one guarded section does not wedge the lock', async () => {
    await expect(withOwnerChoiceLock(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await expect(withOwnerChoiceLock(async () => 'after')).resolves.toBe('after')
  })

  it('never leaves a passwordless login elevated while owner logins are off (12 rounds)', async () => {
    // Models the two real operations, both guarded by the SAME lock the code uses: raising a role
    // (stored in the database) and turning owner logins off (stored in a file). The guards mirror
    // changeMemberRole (refuse raising a passwordless login while owners are off) and the owners-off
    // toggle (refuse turning off while a passwordless login is elevated). Because the lock serializes
    // them, whichever commits first makes the other's guard fire, so the two never both land.
    for (let round = 0; round < 12; round += 1) {
      let elevated = false
      let ownersOff = false
      const passwordless = true
      const raise = () =>
        withOwnerChoiceLock(async () => {
          await Promise.resolve()
          if (ownersOff && passwordless) throw new Error('would strand the login')
          elevated = true
        })
      const turnOff = () =>
        withOwnerChoiceLock(async () => {
          await Promise.resolve()
          if (elevated && passwordless) throw new Error('would strand the login')
          ownersOff = true
        })
      // Alternate which one asks first, so both interleavings are exercised.
      const ops = round % 2 === 0 ? [raise(), turnOff()] : [turnOff(), raise()]
      await Promise.allSettled(ops)
      expect(elevated && ownersOff && passwordless).toBe(false)
    }
  })
})

import os from 'node:os'
import path from 'node:path'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  accountGone,
  addCompanyWaiting,
  bindCompanyAccount,
  blockCompanyAccounts,
  claimCompanyAccount,
  clearCompanyWaiting,
  companyMark,
  companyWaitingList,
  holderOfAccount,
  isCompanyEmailBlocked,
  settleCompanyWaiting,
  subsOfAccount,
} from './store'

const waiting = (issuer: string, sub: string, email: string) => ({
  issuer,
  sub,
  email,
  name: '',
  at: '2027-01-02T00:00:00.000Z',
})

const ISSUER = 'https://login.example.com/'
let folder: string

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-company-accounts-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
})
afterEach(() => vi.unstubAllEnvs())

describe('company sign-in account bindings', () => {
  it('marks an account by a stable hash of issuer and subject, not the subject itself', () => {
    const mark = companyMark(ISSUER, 'sub-123')
    expect(mark).toMatch(/^[0-9a-f]{64}$/)
    expect(mark).toBe(companyMark(ISSUER, 'sub-123'))
    expect(mark).not.toContain('sub-123')
    expect(companyMark(ISSUER, 'sub-123')).not.toBe(companyMark(ISSUER, 'sub-456'))
  })

  it('binds a provider account to a login and finds it back by issuer and subject', () => {
    expect(holderOfAccount(ISSUER, 'sub-1')).toBeNull()
    bindCompanyAccount('u-alice', ISSUER, 'sub-1')
    expect(holderOfAccount(ISSUER, 'sub-1')).toBe('u-alice')
    expect(subsOfAccount('u-alice')).toEqual({ [ISSUER]: 'sub-1' })
  })

  it('keeps one account per issuer on a login and adds another issuer alongside', () => {
    bindCompanyAccount('u-alice', ISSUER, 'sub-1')
    bindCompanyAccount('u-alice', 'https://other/', 'oid-9')
    expect(subsOfAccount('u-alice')).toEqual({ [ISSUER]: 'sub-1', 'https://other/': 'oid-9' })
  })

  it('holds an account on the waiting list, named only by its mark, never the subject', () => {
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-2',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    const list = companyWaitingList()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ login: 'u-alice', email: 'alice@acme.com', name: 'Alice' })
    expect(list[0].account).toBe(companyMark(ISSUER, 'sub-2'))
    expect(JSON.stringify(list)).not.toContain('sub-2')
  })

  it('keeps only the newest claim for a login (one waiting entry each)', () => {
    const base = { email: 'alice@acme.com', name: 'Alice', at: '2027-01-02T00:00:00.000Z' }
    addCompanyWaiting('u-alice', { issuer: ISSUER, sub: 'sub-2', ...base })
    addCompanyWaiting('u-alice', { issuer: ISSUER, sub: 'sub-3', ...base })
    const list = companyWaitingList()
    expect(list).toHaveLength(1)
    expect(list[0].account).toBe(companyMark(ISSUER, 'sub-3'))
  })

  it('lets a waiting account in: binds it and clears the waiting entry', () => {
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-2',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    const outcome = settleCompanyWaiting('u-alice', companyMark(ISSUER, 'sub-2'), true)
    expect(outcome).toEqual({ email: 'alice@acme.com' })
    expect(companyWaitingList()).toHaveLength(0)
    expect(holderOfAccount(ISSUER, 'sub-2')).toBe('u-alice')
  })

  it('turns a waiting account away: drops it without binding', () => {
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-2',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    const outcome = settleCompanyWaiting('u-alice', companyMark(ISSUER, 'sub-2'), false)
    expect(outcome).toEqual({ email: 'alice@acme.com' })
    expect(companyWaitingList()).toHaveLength(0)
    expect(holderOfAccount(ISSUER, 'sub-2')).toBeNull()
  })

  it('refuses a stale decision: the page showed an account that no longer waits', () => {
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-3',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    // The owner's page was showing the older sub-2 claim.
    const outcome = settleCompanyWaiting('u-alice', companyMark(ISSUER, 'sub-2'), true)
    expect(outcome).toHaveProperty('conflict')
    expect(companyWaitingList()).toHaveLength(1)
  })

  it('refuses letting in an account another login has taken meanwhile', () => {
    bindCompanyAccount('u-bob', ISSUER, 'sub-2')
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-2',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    const outcome = settleCompanyWaiting('u-alice', companyMark(ISSUER, 'sub-2'), true)
    expect(outcome).toHaveProperty('conflict')
    expect(holderOfAccount(ISSUER, 'sub-2')).toBe('u-bob')
  })

  it('blocks a removed person by address and by every bound account, and drops their waiting entry', () => {
    bindCompanyAccount('u-alice', ISSUER, 'sub-1')
    bindCompanyAccount('u-alice', 'https://other/', 'oid-9')
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-5',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    blockCompanyAccounts('u-alice', subsOfAccount('u-alice'), 'Alice@Acme.com')
    expect(isCompanyEmailBlocked('alice@acme.com')).toBe(true)
    expect(accountGone(ISSUER, 'sub-1')).toBe('alice@acme.com')
    expect(accountGone('https://other/', 'oid-9')).toBe('alice@acme.com')
    expect(companyWaitingList()).toHaveLength(0)
    expect(subsOfAccount('u-alice')).toEqual({})
  })

  it('clears a block on an account when it is bound again (re-invited)', () => {
    blockCompanyAccounts('u-alice', { [ISSUER]: 'sub-1' }, 'alice@acme.com')
    expect(accountGone(ISSUER, 'sub-1')).toBe('alice@acme.com')
    bindCompanyAccount('u-new', ISSUER, 'sub-1')
    expect(accountGone(ISSUER, 'sub-1')).toBeNull()
  })

  it('clears the whole waiting list when the provider is replaced', () => {
    addCompanyWaiting('u-alice', {
      issuer: ISSUER,
      sub: 'sub-2',
      email: 'alice@acme.com',
      name: 'Alice',
      at: '2027-01-02T00:00:00.000Z',
    })
    clearCompanyWaiting()
    expect(companyWaitingList()).toHaveLength(0)
  })

  it('reads an old file that held only { emails } without losing the block', () => {
    writeFileSync(
      path.join(folder, '.socket-company-sign-in-removed.json'),
      JSON.stringify({ emails: ['old@acme.com'] })
    )
    expect(isCompanyEmailBlocked('old@acme.com')).toBe(true)
    // A new binding write must preserve the old emails.
    bindCompanyAccount('u-x', ISSUER, 'sub-x')
    expect(isCompanyEmailBlocked('old@acme.com')).toBe(true)
    expect(holderOfAccount(ISSUER, 'sub-x')).toBe('u-x')
  })

  it('leaves no lock file behind after a run of writes', () => {
    bindCompanyAccount('u-a', ISSUER, 'sub-1')
    addCompanyWaiting('u-b', { issuer: ISSUER, sub: 'sub-2', email: 'b@acme.com', name: 'B', at: 'x' })
    settleCompanyWaiting('u-b', companyMark(ISSUER, 'sub-2'), false)
    expect(readdirSync(folder).some((name) => name.endsWith('.lock'))).toBe(false)
  })

  it('with no secrets volume, reads are empty and writes are harmless no-ops', () => {
    vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', '')
    vi.stubEnv('SNIPPETS_MANAGEMENT_FOLDER', '')
    expect(() => bindCompanyAccount('u-a', ISSUER, 'sub-1')).not.toThrow()
    expect(holderOfAccount(ISSUER, 'sub-1')).toBeNull()
    expect(companyWaitingList()).toEqual([])
  })
})

describe('company sign-in atomic claim (one locked compare-and-write)', () => {
  it('binds an unbound login, then holds a second account for the same login', () => {
    expect(claimCompanyAccount('u-alice', ISSUER, 'sub-1', 'alice@acme.com', waiting(ISSUER, 'sub-1', 'alice@acme.com'))).toBe('signed-in')
    expect(holderOfAccount(ISSUER, 'sub-1')).toBe('u-alice')
    // A different account on the same login must not bind; it waits.
    expect(claimCompanyAccount('u-alice', ISSUER, 'sub-2', 'alice@acme.com', waiting(ISSUER, 'sub-2', 'alice@acme.com'))).toBe('waiting')
    expect(holderOfAccount(ISSUER, 'sub-2')).toBeNull()
    expect(companyWaitingList().map((w) => w.account)).toEqual([companyMark(ISSUER, 'sub-2')])
  })

  it('is idempotent for the account a login already holds', () => {
    claimCompanyAccount('u-alice', ISSUER, 'sub-1', 'alice@acme.com', waiting(ISSUER, 'sub-1', 'alice@acme.com'))
    expect(claimCompanyAccount('u-alice', ISSUER, 'sub-1', 'alice@acme.com', waiting(ISSUER, 'sub-1', 'alice@acme.com'))).toBe('signed-in')
    expect(companyWaitingList()).toHaveLength(0)
  })

  it('holds an account another login already holds (two logins, one account)', () => {
    claimCompanyAccount('u-bob', ISSUER, 'sub-9', 'bob@acme.com', waiting(ISSUER, 'sub-9', 'bob@acme.com'))
    // A second login claims the same provider account: it must not open a second login.
    expect(claimCompanyAccount('u-alice', ISSUER, 'sub-9', 'alice@acme.com', waiting(ISSUER, 'sub-9', 'alice@acme.com'))).toBe('waiting')
    expect(holderOfAccount(ISSUER, 'sub-9')).toBe('u-bob')
  })

  it('holds a removed account returning under a new address, but binds it under its old one', () => {
    blockCompanyAccounts('u-old', { [ISSUER]: 'sub-5' }, 'old@acme.com')
    // New address, blocked account -> waits.
    expect(claimCompanyAccount('u-new', ISSUER, 'sub-5', 'new@acme.com', waiting(ISSUER, 'sub-5', 'new@acme.com'))).toBe('waiting')
    // The same address the block names -> binds (the person re-invited under their own address).
    expect(claimCompanyAccount('u-back', ISSUER, 'sub-5', 'old@acme.com', waiting(ISSUER, 'sub-5', 'old@acme.com'))).toBe('signed-in')
    expect(accountGone(ISSUER, 'sub-5')).toBeNull()
  })

  it('two accounts racing for one unbound login: exactly one binds, the other waits', () => {
    // The claim reads, decides and writes in one synchronous lock, so even called back to back on
    // the same unbound login only the first binds; the rest are held.
    const results = [
      claimCompanyAccount('u-race', ISSUER, 'sub-A', 'race@acme.com', waiting(ISSUER, 'sub-A', 'race@acme.com')),
      claimCompanyAccount('u-race', ISSUER, 'sub-B', 'race@acme.com', waiting(ISSUER, 'sub-B', 'race@acme.com')),
      claimCompanyAccount('u-race', ISSUER, 'sub-C', 'race@acme.com', waiting(ISSUER, 'sub-C', 'race@acme.com')),
    ]
    expect(results.filter((r) => r === 'signed-in')).toHaveLength(1)
    expect(results.filter((r) => r === 'waiting')).toHaveLength(2)
    expect(subsOfAccount('u-race')).toEqual({ [ISSUER]: 'sub-A' })
  })
})

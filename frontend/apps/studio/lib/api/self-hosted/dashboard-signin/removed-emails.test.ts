import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { blockCompanyEmail, isCompanyEmailBlocked, unblockCompanyEmail } from './store'

let folder: string

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-company-removed-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
})
afterEach(() => vi.unstubAllEnvs())

describe('company sign-in removal block', () => {
  it('is empty until an address is blocked', () => {
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(false)
  })

  it('blocks a removed address, case-insensitively, and clears it on re-invite', () => {
    blockCompanyEmail('Person@Acme.com')
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(true)
    expect(isCompanyEmailBlocked('PERSON@ACME.COM')).toBe(true)

    unblockCompanyEmail('person@acme.com')
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(false)
  })

  it('leaves other addresses alone', () => {
    blockCompanyEmail('one@acme.com')
    expect(isCompanyEmailBlocked('two@acme.com')).toBe(false)
  })

  it('does not duplicate a repeated block, and unblock removes it fully', () => {
    blockCompanyEmail('person@acme.com')
    blockCompanyEmail('person@acme.com')
    unblockCompanyEmail('person@acme.com')
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(false)
  })

  it('treats a damaged block file as blocking, so a removed person is not let back in', () => {
    writeFileSync(path.join(folder, '.socket-company-sign-in-removed.json'), '{ not json')
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(true)
  })

  it('with no secrets volume, nothing is blocked and blocking is a harmless no-op', () => {
    vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', '')
    vi.stubEnv('SNIPPETS_MANAGEMENT_FOLDER', '')
    expect(() => blockCompanyEmail('person@acme.com')).not.toThrow()
    expect(isCompanyEmailBlocked('person@acme.com')).toBe(false)
  })
})

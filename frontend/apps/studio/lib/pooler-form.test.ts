import { describe, expect, it } from 'vitest'

import { POOLER_DEFAULTS, type PoolerStatus } from './api/self-hosted/pooler'
import { connectionString, formFromStatus, parseAllowed, settingsFromForm } from './pooler-form'

const status: PoolerStatus = {
  available: true,
  reason: null,
  enabled: true,
  state: 'running',
  settings: { ...POOLER_DEFAULTS, allowed: ['203.0.113.7/32', '198.51.100.0/24'] },
  database: 'postgres',
  inside: { host: 'socket-default-pooler', transactionPort: 6543, sessionPort: 5432 },
  outside: null,
}

describe('the pooler form', () => {
  it('reads addresses from lines, commas and spaces', () => {
    expect(parseAllowed('203.0.113.7\n 198.51.100.0/24, 203.0.113.7  ')).toEqual([
      '203.0.113.7',
      '198.51.100.0/24',
    ])
    expect(parseAllowed('  \n')).toEqual([])
  })

  it('goes from the server to the form and back', () => {
    const form = formFromStatus(status)
    expect(form.outside).toBe(false)
    expect(form.allowedText).toBe('203.0.113.7/32\n198.51.100.0/24')
    expect(settingsFromForm({ ...form, outside: true })).toMatchObject({
      outside: true,
      poolSize: 15,
      allowed: ['203.0.113.7/32', '198.51.100.0/24'],
    })
  })

  it('never asks for outside access while the pooler is off', () => {
    const form = { ...formFromStatus(status), enabled: false, outside: true }
    expect(settingsFromForm(form).outside).toBe(false)
  })

  it('sends text that is not a number as not a number, for the server to refuse', () => {
    const form = { ...formFromStatus(status), poolSize: '15 or so' }
    expect(Number.isNaN(settingsFromForm(form).poolSize)).toBe(true)
  })

  it('writes connection strings without the password', () => {
    expect(connectionString('db.example.com', 6543, 'postgres', true)).toBe(
      'postgresql://postgres:[YOUR-PASSWORD]@db.example.com:6543/postgres?sslmode=require'
    )
    expect(connectionString('socket-default-pooler', 5432, 'postgres')).not.toContain('sslmode')
  })
})

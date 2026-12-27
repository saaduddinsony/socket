import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { isCopyDue, withoutKeys } from './index'

vi.mock('../../metadata', () => ({ getProjectStack: vi.fn(), ProjectRemovedError: class {} }))

describe("the description of Stripe's resources", () => {
  // The columns of the `stripe` tables come from this file. A project that already has the
  // tables gets no new columns by itself, so a change here needs a look at that first.
  // Checked once against the full description: both make the same tables and indexes.
  it('is the one the tables were checked with', () => {
    const file = readFileSync(path.join(__dirname, 'spec.json'))
    expect(crypto.createHash('sha256').update(file).digest('hex')).toBe(
      '84bff362264809ce7447aef893edcbab0adc1c4b7412f03e4e701d260e497567'
    )
  })
})

describe('when everything is copied again', () => {
  const now = Date.parse('2026-12-27T12:00:00Z')
  const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString()

  it.each([
    ['never copied', undefined, true, true],
    ['cut short', { closed_at: null, status: 'running' }, true, true],
    [
      'yesterday, Stripe sends changes',
      { closed_at: hoursAgo(23), status: 'complete' },
      true,
      false,
    ],
    [
      'a day ago, Stripe sends changes',
      { closed_at: hoursAgo(24), status: 'complete' },
      true,
      true,
    ],
    [
      '5 hours ago, no changes arrive',
      { closed_at: hoursAgo(5), status: 'complete' },
      false,
      false,
    ],
    ['6 hours ago, no changes arrive', { closed_at: hoursAgo(6), status: 'complete' }, false, true],
    ['failed an hour ago', { closed_at: hoursAgo(1), status: 'error' }, true, true],
    ['failed just now', { closed_at: hoursAgo(0.5), status: 'error' }, true, false],
  ])('%s', (_what, last, hasWebhook, due) => {
    expect(isCopyDue(last, hasWebhook, now)).toBe(due)
  })
})

it('leaves keys out of every message', () => {
  const key = ['sk', 'test', 'abcDEF123'].join('_')
  expect(withoutKeys(`Invalid API Key provided: ${key}`)).toBe('Invalid API Key provided: sk_...')
})

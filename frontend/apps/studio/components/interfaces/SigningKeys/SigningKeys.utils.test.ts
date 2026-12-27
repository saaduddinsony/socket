import { describe, expect, it } from 'vitest'

import { NEXT_STEP, quietForAWeek, stillInUse } from './SigningKeys.utils'
import type { SigningView } from '@/data/config/signing-keys-query'

const DAY = 24 * 60 * 60 * 1000
const now = Date.parse('2027-02-01T00:00:00Z')
const ago = (days: number) => new Date(now - days * DAY).toISOString()

const view: SigningView = {
  available: true,
  reason: null,
  step: 'switched',
  changedAt: ago(8),
  keys: [],
  busy: null,
  error: null,
  canUndo: true,
  undoUntil: null,
  oldKeyUse: { anon: null, service: null, user: ago(1) },
  sqlWithOldKey: [],
  linksSafeSince: null,
  signIns: { pair: null, past: [] },
}

describe('before the old keys end', () => {
  it('says that something still uses them', () => {
    expect(stillInUse(view, now)).toBe(false)
    expect(
      stillInUse({ ...view, oldKeyUse: { anon: ago(2), service: null, user: null } }, now)
    ).toBe(true)
    expect(
      stillInUse({ ...view, oldKeyUse: { anon: null, service: ago(9), user: null } }, now)
    ).toBe(false)
    expect(stillInUse({ ...view, sqlWithOldKey: ['function public.notify'] }, now)).toBe(true)
  })

  it('says that nothing did for a week only after a week', () => {
    expect(quietForAWeek(view, now)).toBe(true)
    expect(quietForAWeek({ ...view, changedAt: ago(6) }, now)).toBe(false)
    expect(quietForAWeek({ ...view, step: 'prepared' }, now)).toBe(false)
    expect(quietForAWeek({ ...view, sqlWithOldKey: ['x'] }, now)).toBe(false)
  })

  it('leads from one step to the next', () => {
    expect(
      ['first', 'prepared', 'switched', 'settled'].map((step) => NEXT_STEP[step as 'first'].action)
    ).toEqual(['prepare', 'switch', 'retire', 'prepare'])
  })
})

import { describe, expect, it } from 'vitest'

import { alertNote, issueHref, lasted, splitIssues, type Issue } from './Issues.utils'

describe('Issues page helpers', () => {
  it('fills the project and organization into a link, and gives none without them', () => {
    expect(issueHref('/project/:ref/logs?service=auth', 'default')).toBe(
      '/project/default/logs?service=auth'
    )
    expect(issueHref('/org/:org/updates', 'default', 'my-org')).toBe('/org/my-org/updates')
    expect(issueHref('/org/:org/updates', 'default')).toBeNull()
    expect(issueHref('https://elsewhere.example', 'default')).toBeNull()
    expect(issueHref(null, 'default')).toBeNull()
  })

  it('says how long a problem lasted', () => {
    const start = '2026-12-27T00:00:00Z'
    expect(lasted(start, '2026-12-27T00:00:20Z')).toBe('less than a minute')
    expect(lasted(start, '2026-12-27T00:01:00Z')).toBe('1 minute')
    expect(lasted(start, '2026-12-27T03:00:00Z')).toBe('3 hours')
    expect(lasted(start, null, Date.parse('2026-12-30T00:00:00Z'))).toBe('3 days')
  })

  it('says what happened to the alert', () => {
    expect(alertNote({ openAlert: null, endAlert: null, endedAt: null })).toBeNull()
    expect(alertNote({ openAlert: 'sent', endAlert: null, endedAt: null })).toBe('Alert sent')
    expect(alertNote({ openAlert: 'sent', endAlert: 'sent', endedAt: 'x' })).toMatch(
      /began and when it ended/
    )
    expect(
      alertNote({ openAlert: 'The webhook answered 403', endAlert: null, endedAt: null })
    ).toMatch(/did not get through: The webhook answered 403/)
  })

  it('puts open problems first and the newest ended ones on top', () => {
    const issue = (id: string, endedAt: string | null) => ({ id, endedAt }) as Issue
    const { open, ended } = splitIssues([
      issue('a', '2026-12-26T00:00:00Z'),
      issue('b', null),
      issue('c', '2026-12-27T00:00:00Z'),
    ])
    expect(open.map((i) => i.id)).toEqual(['b'])
    expect(ended.map((i) => i.id)).toEqual(['c', 'a'])
  })
})

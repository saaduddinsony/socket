import { describe, expect, it } from 'vitest'

import { auditLogSql, parseAuditLogFilter } from './auth-audit-log'

const id = '7f0c2f0e-6c1c-4a53-9a2b-1c36b7a4b3aa'

describe('the audit log', () => {
  it('sends what a person typed as values, never as SQL', () => {
    const typed = "50%_o'clock"
    const { query, parameters } = auditLogSql(parseAuditLogFilter({ search: typed }))
    expect(query).not.toContain('clock')
    expect(parameters).toEqual(["%50\\%\\_o'clock%", typed])
  })

  it('leaves out renewed sessions only when nothing else was asked for', () => {
    expect(parseAuditLogFilter({ refreshes: 'hide' }).withoutRefreshes).toBe(true)
    expect(parseAuditLogFilter({ refreshes: 'hide', action: 'token_refreshed' })).toMatchObject({
      action: 'token_refreshed',
      withoutRefreshes: false,
    })
  })

  it('goes on after the entry it stopped at', () => {
    const filter = parseAuditLogFilter({ before_at: '2026-12-27T10:00:00.123456Z', before_id: id })
    const { query, parameters } = auditLogSql(filter)
    expect(query).toContain('(e.created_at, e.id) < ($1::timestamptz, $2::uuid)')
    expect(parameters).toEqual(['2026-12-27T10:00:00.123456Z', id])
  })

  it.each([{ action: "x' OR 1=1" }, { before_at: 'x', before_id: id }, { before_id: id }])(
    'refuses %o',
    (query) => {
      expect(() => parseAuditLogFilter(query)).toThrow()
    }
  )
})

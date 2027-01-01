import { describe, expect, it } from 'vitest'

import { missingRolesSql } from './roles'

describe('missingRolesSql', () => {
  it('makes nothing when a project names no roles', () => {
    expect(missingRolesSql([])).toBe('')
  })

  it('names each role once, whatever is in its name, and makes none that can sign in', () => {
    const sql = missingRolesSql([
      { name: "shop's keeper", inherit: true, owns: true, creates: true },
      { name: 'reader', inherit: false, owns: false, creates: false },
    ])
    expect(sql).toContain(`('shop''s keeper', true, true, true), ('reader', false, false, false)`)
    expect(sql).toContain('create role %I nologin')
    expect(sql).not.toMatch(/password|superuser|bypassrls/)
  })
})

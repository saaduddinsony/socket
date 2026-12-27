import { describe, expect, it } from 'vitest'

import { cliRefOf, findByAnyRef, isCliRef } from './cli-ref'

describe('project IDs for the Supabase CLI', () => {
  it('gives every ID a form of twenty lowercase letters, always the same one', () => {
    for (const ref of ['default', 'shop-eu', 'a', 'Project_1', 'x'.repeat(63)]) {
      expect(cliRefOf(ref)).toMatch(/^[a-z]{20}$/)
      expect(cliRefOf(ref)).toBe(cliRefOf(ref))
    }
    expect(cliRefOf('default')).not.toBe(cliRefOf('default2'))
  })

  it('leaves an ID alone that already has that form', () => {
    expect(cliRefOf('ripfktagiynlyjvlcmlq')).toBe('ripfktagiynlyjvlcmlq')
    expect(isCliRef('ripfktagiynlyjvlcmlq')).toBe(true)
    expect(isCliRef('default')).toBe(false)
  })

  it('finds a project by either form', () => {
    const projects = [{ ref: 'default' }, { ref: 'ripfktagiynlyjvlcmlq' }]
    expect(findByAnyRef(projects, 'default')).toBe(projects[0])
    expect(findByAnyRef(projects, cliRefOf('default'))).toBe(projects[0])
    expect(findByAnyRef(projects, 'ripfktagiynlyjvlcmlq')).toBe(projects[1])
    expect(findByAnyRef(projects, 'zzzzzzzzzzzzzzzzzzzz')).toBeUndefined()
    expect(findByAnyRef(projects, 'nope')).toBeUndefined()
  })

  it('finds a project by the ID people see, now or before', () => {
    const projects = [
      { ref: 'default' },
      { ref: 'ripfktagiynlyjvlcmlq', slug: 'shop-eu', previous_slugs: ['shop'] },
    ]
    expect(findByAnyRef(projects, 'shop-eu')).toBe(projects[1])
    expect(findByAnyRef(projects, 'shop')).toBe(projects[1])
    expect(findByAnyRef(projects, 'nope')).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'

import { cleanProjectIdInput, projectIdProblem, suggestProjectId } from './project-id'

describe('suggestProjectId', () => {
  it('follows the name', () => {
    expect(suggestProjectId('My Shop')).toBe('my-shop')
    expect(suggestProjectId('  My Shop (EU) ')).toBe('my-shop-eu')
    expect(suggestProjectId('Café_Münster.v2')).toBe('cafe-munster-v2')
  })

  it('gives an ID that is always valid, or nothing', () => {
    for (const name of ['2024 Launch', 'Default', 'api', 'a'.repeat(80), 'x - - y', 'New']) {
      const id = suggestProjectId(name)
      expect(id).not.toBe('')
      expect(projectIdProblem(id)).toBeNull()
    }
    expect(suggestProjectId('2024 Launch')).toBe('p-2024-launch')
    expect(suggestProjectId('Default')).toBe('default-project')
  })

  it('gives nothing when the name has nothing to make an ID of', () => {
    expect(suggestProjectId('')).toBe('')
    expect(suggestProjectId('ab')).toBe('')
    expect(suggestProjectId('প্রকল্প এক')).toBe('')
    expect(suggestProjectId('!!!')).toBe('')
  })
})

describe('projectIdProblem', () => {
  it('accepts lowercase words joined by single hyphens', () => {
    for (const id of ['abc', 'my-shop', 'shop2', 'a1-b2-c3', 'a'.repeat(40)]) {
      expect(projectIdProblem(id)).toBeNull()
    }
  })

  it('says what is wrong', () => {
    expect(projectIdProblem('ab')).toMatch(/at least 3/)
    expect(projectIdProblem('a'.repeat(41))).toMatch(/at most 40/)
    expect(projectIdProblem('1shop')).toMatch(/start with a lowercase letter/)
    expect(projectIdProblem('-shop')).toMatch(/start with a lowercase letter/)
    expect(projectIdProblem('My-Shop')).toMatch(/start with a lowercase letter/)
    for (const id of [
      'my-Shop',
      'my--shop',
      'my-shop-',
      'my_shop',
      'my shop',
      'my/shop',
      'a.b.c',
    ]) {
      expect(projectIdProblem(id)).toMatch(/lowercase letters/)
    }
  })

  it('refuses the words Socket uses in its own addresses', () => {
    for (const id of ['default', 'new', 'api', 'projects', 'sign-in']) {
      expect(projectIdProblem(id)).toMatch(/Socket uses itself/)
    }
  })

  it('refuses anything that could reach outside a path segment', () => {
    for (const id of ['../etc', 'a/b', 'abc\n', 'abc def', 'abc%2f', 'abc;rm']) {
      expect(projectIdProblem(id)).not.toBeNull()
    }
  })
})

describe('cleanProjectIdInput', () => {
  it('keeps typing possible: a hyphen at the end stays', () => {
    expect(cleanProjectIdInput('My Shop')).toBe('my-shop')
    expect(cleanProjectIdInput('my-')).toBe('my-')
    expect(cleanProjectIdInput('my--shop')).toBe('my-shop')
    expect(cleanProjectIdInput('-my')).toBe('my')
    expect(cleanProjectIdInput('a'.repeat(60))).toHaveLength(40)
  })
})

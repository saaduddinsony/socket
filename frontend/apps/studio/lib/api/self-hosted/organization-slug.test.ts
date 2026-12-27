import { describe, expect, it } from 'vitest'

import {
  cleanOrganizationSlugInput,
  organizationSlugProblem,
  suggestOrganizationSlug,
} from './organization-slug'

describe('organization slugs', () => {
  it('suggests a slug from a name', () => {
    expect(suggestOrganizationSlug('Acme Shop (EU)')).toBe('acme-shop-eu')
    expect(suggestOrganizationSlug('  Café Ünited  ')).toBe('cafe-united')
    expect(suggestOrganizationSlug('42 Labs')).toBe('42-labs')
  })

  it('suggests nothing when the name has nothing to make a slug of', () => {
    expect(suggestOrganizationSlug('')).toBe('')
    expect(suggestOrganizationSlug('ab')).toBe('')
    expect(suggestOrganizationSlug('প্রকল্প এক')).toBe('')
  })

  it('never suggests a slug that is too long or ends in a hyphen', () => {
    const slug = suggestOrganizationSlug(`${'a'.repeat(62)} team`)
    expect(slug).toBe('a'.repeat(62))
    expect(organizationSlugProblem(slug)).toBeNull()
  })

  it('cleans what is typed and keeps a hyphen at the end for the next word', () => {
    expect(cleanOrganizationSlugInput('My Team')).toBe('my-team')
    expect(cleanOrganizationSlugInput('my-')).toBe('my-')
    expect(cleanOrganizationSlugInput('--a__b..c')).toBe('a-b-c')
  })

  it('says what is wrong with a slug', () => {
    expect(organizationSlugProblem('ab')).toMatch(/at least 3/)
    expect(organizationSlugProblem('a'.repeat(64))).toMatch(/at most 63/)
    expect(organizationSlugProblem('my-')).toMatch(/single hyphens/)
    expect(organizationSlugProblem('My-Team')).toMatch(/lowercase/)
    expect(organizationSlugProblem('acme-shop')).toBeNull()
    expect(organizationSlugProblem('default-org-slug')).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'

import { EVENT_TYPES, memberData } from './events'

describe('member webhook payloads', () => {
  it('carries the organization, email and role, and nothing else', () => {
    const data = memberData({ organization_id: '7', email: 'sam@example.com', role_id: 3 })
    expect(data).toEqual({ organization_id: 7, email: 'sam@example.com', role_id: 3 })
    expect(Object.keys(data).sort()).toEqual(['email', 'organization_id', 'role_id'])
  })

  it('never lets an invitation token or link through, even if one is passed in', () => {
    const data = memberData({
      organization_id: 7,
      email: 'sam@example.com',
      role_id: 3,
      // a caller might spread a whole invitation row in; the builder must pick only the safe fields
      token: 'abc123secret',
      invite_link: 'https://app/invite/abc123secret',
    } as unknown as Parameters<typeof memberData>[0])
    expect(JSON.stringify(data)).not.toContain('abc123secret')
    expect(data).not.toHaveProperty('token')
    expect(data).not.toHaveProperty('invite_link')
  })

  it('emits only event types the webhook catalog offers', () => {
    expect(EVENT_TYPES.organization).toContain('organization.member_invited')
    expect(EVENT_TYPES.organization).toContain('organization.member_removed')
  })
})

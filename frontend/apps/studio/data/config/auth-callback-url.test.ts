import { describe, expect, it } from 'vitest'

import { authCallbackUrl } from './auth-callback-url'

describe('authCallbackUrl', () => {
  it('uses the ID the Auth service uses, not the one a person gave the project', () => {
    expect(
      authCallbackUrl('https://socket.example.com/projects/shop', {
        ref: 'shop',
        internal_ref: 'pabcdefghijklmnopqrs',
      })
    ).toBe('https://socket.example.com/projects/pabcdefghijklmnopqrs/auth/v1/callback')
  })

  it('leaves the default project and a custom domain as they are', () => {
    expect(
      authCallbackUrl('https://socket.example.com', { ref: 'default', internal_ref: 'default' })
    ).toBe('https://socket.example.com/auth/v1/callback')
    expect(
      authCallbackUrl('https://api.example.com', { ref: 'shop', internal_ref: 'pabcdefghijklmnopqrs' })
    ).toBe('https://api.example.com/auth/v1/callback')
    expect(authCallbackUrl(undefined, undefined)).toBeUndefined()
  })
})

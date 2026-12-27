import { describe, expect, it } from 'vitest'

import {
  API_KEY_PREFIX,
  generateApiKey,
  hashApiKey,
  maskApiKey,
  roleOfType,
  validateKeyName,
} from './api-keys'

describe('API keys made in the dashboard', () => {
  it('makes keys the gateway accepts as text: letters, digits, underscore and dash', () => {
    for (const type of ['publishable', 'secret'] as const) {
      const key = generateApiKey(type)
      expect(key.startsWith(API_KEY_PREFIX[type])).toBe(true)
      // The same rule the helper applies before it writes a key into the gateway
      expect(key).toMatch(/^sb_(publishable|secret)_[A-Za-z0-9_-]{16,}$/)
      expect(generateApiKey(type)).not.toBe(key)
    }
  })

  it('gives a secret key the service role and a publishable key the anon role', () => {
    expect(roleOfType('secret')).toBe('service')
    expect(roleOfType('publishable')).toBe('anon')
  })

  it('shows a publishable key whole and only the start of a secret key', () => {
    const publishable = generateApiKey('publishable')
    expect(maskApiKey(publishable, 'publishable')).toBe(publishable)

    const secret = generateApiKey('secret')
    const masked = maskApiKey(secret, 'secret')
    expect(masked.startsWith(secret.slice(0, 15))).toBe(true)
    expect(masked).not.toContain(secret.slice(15))
  })

  it('hashes a key the same way every time, and differently per key', () => {
    expect(hashApiKey('sb_secret_one')).toBe(hashApiKey('sb_secret_one'))
    expect(hashApiKey('sb_secret_one')).not.toBe(hashApiKey('sb_secret_two'))
    expect(hashApiKey('sb_secret_one')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses names that are taken by the first two keys or are not plain', () => {
    expect(validateKeyName('mobile_app')).toBe('mobile_app')
    for (const name of ['anon', 'service_role', 'abc', 'Mobile', '1key', 'has space', '', 5]) {
      expect(() => validateKeyName(name)).toThrow()
    }
  })
})

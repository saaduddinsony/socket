import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openSecret, sealSecret, SettingsError } from './project-settings'
import { validateRealtimeSettings } from './realtime-config'
import { storageServiceEnv, validateStorageSettings } from './storage-config'

beforeEach(() => {
  vi.stubEnv('AUTH_JWT_SECRET', 'a-jwt-secret-with-at-least-32-characters')
})
afterEach(() => vi.unstubAllEnvs())

describe('secrets among the saved settings', () => {
  it('are stored unreadable and opened again with the server key', () => {
    const sealed = sealSecret('s3-secret', 'a')
    expect(sealed).not.toContain('s3-secret')
    expect(sealed).not.toBe(sealSecret('s3-secret', 'a'))
    expect(openSecret(sealed, 'a')).toBe('s3-secret')
  })

  it('cannot be opened with the key of another server', () => {
    const sealed = sealSecret('s3-secret', 'a')
    vi.stubEnv('AUTH_JWT_SECRET', 'the-jwt-secret-of-some-other-server-1234')
    expect(openSecret(sealed, 'a')).toBeUndefined()
    expect(openSecret('plain text', 'a')).toBeUndefined()
  })

  it('stay readable after the JWT secret is replaced, when the old one becomes the encryption key', () => {
    const old = sealSecret('s3-secret', 'a')
    vi.stubEnv('SOCKET_ENCRYPTION_KEY', 'a-jwt-secret-with-at-least-32-characters')
    vi.stubEnv('AUTH_JWT_SECRET', 'a-new-jwt-secret-with-at-least-32-chars')
    expect(openSecret(old, 'a')).toBe('s3-secret')
  })

  it('stay readable when SOCKET_ENCRYPTION_KEY is added later, and then use it', () => {
    const old = sealSecret('s3-secret', 'a')
    vi.stubEnv('SOCKET_ENCRYPTION_KEY', 'an-encryption-key-of-its-own')
    expect(openSecret(old, 'a')).toBe('s3-secret')

    const fresh = sealSecret('other', 'a')
    vi.stubEnv('SOCKET_ENCRYPTION_KEY', '')
    expect(openSecret(fresh, 'a')).toBeUndefined()
  })
})

describe('storage settings', () => {
  const current = { fileSizeLimit: 52428800, imageTransformation: true, s3Protocol: true }

  it('take an upload size from 1 byte to 500 GB', () => {
    expect(validateStorageSettings({ fileSizeLimit: 1073741824 }, current).fileSizeLimit).toBe(
      1073741824
    )
    for (const fileSizeLimit of [0, -5, 1.5, 'big', 500 * 1024 ** 3 + 1]) {
      expect(() => validateStorageSettings({ fileSizeLimit }, current)).toThrow(SettingsError)
    }
  })

  it('give the storage service nothing while nothing is saved', () => {
    expect(storageServiceEnv(undefined, undefined)).toEqual({})
  })

  it('give the storage service the saved values under the names it reads', () => {
    expect(
      storageServiceEnv(
        { fileSizeLimit: 1048576, imageTransformation: false, s3Protocol: true },
        { accessKey: 'id', secretKey: 'secret' }
      )
    ).toEqual({
      FILE_SIZE_LIMIT: 1048576,
      UPLOAD_FILE_SIZE_LIMIT: 1048576,
      ENABLE_IMAGE_TRANSFORMATION: false,
      IMAGE_TRANSFORMATION_ENABLED: false,
      S3_PROTOCOL_ENABLED: true,
      S3_PROTOCOL_ACCESS_KEY_ID: 'id',
      S3_PROTOCOL_ACCESS_KEY_SECRET: 'secret',
    })
  })

  it('ignore a saved value that is not usable, instead of starting storage with it', () => {
    expect(storageServiceEnv({ fileSizeLimit: -1 }, undefined)).toEqual({})
  })

  it('gives Storage the key for signed links, and no key for anything else', () => {
    const { JWT_JWKS } = storageServiceEnv(undefined, undefined, { id: 'key-1', secret: 'c2VjcmV0' })
    expect(JSON.parse(String(JWT_JWKS))).toEqual({
      keys: [],
      urlSigningKey: { kty: 'oct', alg: 'HS512', kid: 'key-1', k: 'c2VjcmV0' },
    })
  })
})

describe('Realtime settings', () => {
  it('keep the known limits and drop what Realtime does not have', () => {
    expect(
      validateRealtimeSettings({
        max_concurrent_users: 500,
        private_only: true,
        connection_pool: 4,
        jwt_secret: 'x',
      })
    ).toEqual({ max_concurrent_users: 500, private_only: true })
  })

  it('refuse a limit outside its range', () => {
    for (const input of [
      { max_concurrent_users: 0 },
      { max_events_per_second: 10001 },
      { max_payload_size_in_kb: '100' },
      { suspend: 'yes' },
    ]) {
      expect(() => validateRealtimeSettings(input)).toThrow(SettingsError)
    }
  })
})

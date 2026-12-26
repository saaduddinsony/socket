import type { NextApiRequest } from 'next'
import { describe, expect, it } from 'vitest'

import { callerOfKeys, databaseMessage, keyOfRequest } from './caller'

const stack = { anonKey: 'anon-key', serviceKey: 'service-key' }
const request = (headers: Record<string, string>) => ({ headers }) as unknown as NextApiRequest

describe('who is calling the contract routes', () => {
  it('knows the two keys of the project', () => {
    expect(callerOfKeys(['service-key'], stack)).toBe('service')
    expect(callerOfKeys(['anon-key'], stack)).toBe('anon')
  })

  it('takes the stronger key when a client sends both', () => {
    expect(callerOfKeys(['anon-key', 'service-key'], stack)).toBe('service')
  })

  it('knows nobody without a key of the project', () => {
    expect(callerOfKeys([], stack)).toBeNull()
    expect(callerOfKeys([null, undefined, ''], stack)).toBeNull()
    expect(callerOfKeys(['service-key-of-another-project'], stack)).toBeNull()
  })

  it('never matches a project whose keys are not set', () => {
    expect(callerOfKeys([''], { anonKey: '', serviceKey: '' })).toBeNull()
    expect(callerOfKeys(['anything'], { anonKey: '', serviceKey: '' })).toBeNull()
  })

  it('reads the key from the bearer token first, then from apikey', () => {
    expect(keyOfRequest(request({ authorization: 'Bearer abc', apikey: 'def' }))).toBe('abc')
    expect(keyOfRequest(request({ apikey: ' def ' }))).toBe('def')
    expect(keyOfRequest(request({ authorization: 'Basic abc' }))).toBeNull()
    expect(keyOfRequest(request({}))).toBeNull()
  })
})

describe('what the database said', () => {
  it('drops the notices and keeps the error', () => {
    expect(
      databaseMessage(
        'psql:<stdin>:2: NOTICE:  extension "vector" already exists, skipping\n' +
          'psql:<stdin>:53: ERROR:  relation "app.notes" already exists\n' +
          'DETAIL:  more'
      )
    ).toBe('relation "app.notes" already exists\nDETAIL:  more')
  })

  it('passes on output that has no error line', () => {
    expect(databaseMessage('psql stopped with exit code 3')).toBe('psql stopped with exit code 3')
    expect(databaseMessage(undefined)).toBe('')
  })
})

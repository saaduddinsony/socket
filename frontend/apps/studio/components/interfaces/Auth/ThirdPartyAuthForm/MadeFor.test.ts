import { describe, expect, it } from 'vitest'

import { appsOf } from './MadeFor'

describe('appsOf', () => {
  it('reads one app, several, and none', () => {
    expect(appsOf('')).toEqual([])
    expect(appsOf(' , ')).toEqual([])
    expect(appsOf('app')).toEqual(['app'])
    expect(appsOf('app, https://app.example.com\napp,other')).toEqual([
      'app',
      'https://app.example.com',
      'other',
    ])
  })
})

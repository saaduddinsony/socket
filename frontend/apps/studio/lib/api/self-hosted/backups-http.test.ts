import { beforeEach, describe, expect, it, vi } from 'vitest'

import { confirms } from './backups-http'

const mocks = vi.hoisted(() => ({ resolveProjectRef: vi.fn() }))
vi.mock('./metadata', () => mocks)
vi.mock('./backups', () => ({ BackupUnavailableError: class extends Error {} }))

describe('confirms', () => {
  beforeEach(() => {
    mocks.resolveProjectRef.mockImplementation(async (id: string) =>
      id === 'my-shop' ? 'abcdefghijklmnopqrst' : id
    )
  })

  it('takes the ID people see, and the internal one', async () => {
    expect(await confirms('my-shop', 'abcdefghijklmnopqrst')).toBe(true)
    expect(await confirms('abcdefghijklmnopqrst', 'abcdefghijklmnopqrst')).toBe(true)
    expect(await confirms('default', 'default')).toBe(true)
  })

  it('refuses another project, a wrong word and nothing', async () => {
    for (const wrong of ['default', 'other-shop', '', undefined, null, true]) {
      expect(await confirms(wrong, 'abcdefghijklmnopqrst')).toBe(false)
    }
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { docsReachable, forgetDocsCheck } from './mcp-docs'

describe('whether the docs tool can be offered', () => {
  beforeEach(() => {
    forgetDocsCheck()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('is yes while the documentation site answers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
    expect(await docsReachable()).toBe(true)
  })

  it('is no on a server with no way out, without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    expect(await docsReachable()).toBe(false)
  })

  it('is no when the site answers with an error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
    expect(await docsReachable()).toBe(false)
  })

  it('asks once and keeps the answer for a while', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    await docsReachable()
    await docsReachable()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

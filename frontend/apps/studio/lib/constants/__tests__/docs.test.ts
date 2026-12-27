import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('constants/docs', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("opens Socket's own documentation from a plain Docs button", async () => {
    const { getDocsLandingUrl } = await import('../docs')
    expect(getDocsLandingUrl()).toBe('https://github.com/saaduddinsony/socket#readme')
  })

  it("builds guide links on Supabase's documentation when nothing else is set", async () => {
    vi.stubEnv('NEXT_PUBLIC_DOCS_URL', '')
    const { DOCS_URL } = await import('../docs')
    expect(`${DOCS_URL}/guides/auth`).toBe('https://supabase.com/docs/guides/auth')
  })

  it('respects NEXT_PUBLIC_DOCS_URL and drops its trailing slash', async () => {
    vi.stubEnv('NEXT_PUBLIC_DOCS_URL', 'https://my-docs.example.com/')
    const { DOCS_URL } = await import('../docs')
    expect(`${DOCS_URL}/guides/auth`).toBe('https://my-docs.example.com/guides/auth')
  })

  it('has no feedback address while the repository has no Issues page', async () => {
    const { SOCKET_NEW_ISSUE_URL } = await import('../docs')
    expect(SOCKET_NEW_ISSUE_URL).toBeNull()
  })

  it("recognises a link to Supabase's documentation", async () => {
    const { isUpstreamDocsUrl } = await import('../docs')
    expect(isUpstreamDocsUrl('https://supabase.com/docs/guides/database')).toBe(true)
    expect(isUpstreamDocsUrl('https://supabase.com/docs')).toBe(true)
    expect(isUpstreamDocsUrl('https://supabase.com/docs-archive/x')).toBe(false)
    expect(isUpstreamDocsUrl('https://github.com/saaduddinsony/socket#readme')).toBe(false)
    expect(isUpstreamDocsUrl('/project/default')).toBe(false)
    expect(isUpstreamDocsUrl(undefined)).toBe(false)
  })
})

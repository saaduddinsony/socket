import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('constants/docs', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("leads to Socket's own documentation, and with a path to Supabase's", async () => {
    vi.stubEnv('NEXT_PUBLIC_DOCS_URL', '')
    const { getDocsLandingUrl } = await import('../docs')
    const { DOCS_URL } = await import('../index')
    expect(getDocsLandingUrl()).toBe('https://github.com/saaduddinsony/socket')
    expect(DOCS_URL).toBe('https://supabase.com/docs')
  })

  it('uses the address a build names', async () => {
    vi.stubEnv('NEXT_PUBLIC_DOCS_URL', 'https://docs.example.com')
    const { getDocsLandingUrl } = await import('../docs')
    const { DOCS_URL } = await import('../index')
    expect(getDocsLandingUrl()).toBe('https://docs.example.com')
    expect(DOCS_URL).toBe('https://docs.example.com')
  })
})

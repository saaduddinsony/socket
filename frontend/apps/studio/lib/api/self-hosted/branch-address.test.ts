import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./query', () => ({ executeQuery: vi.fn() }))

async function load(publicUrl: string) {
  vi.resetModules()
  vi.stubEnv('SUPABASE_PUBLIC_URL', publicUrl)
  return (await import('./metadata')).getBranchAddress
}

describe('getBranchAddress', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('builds the main branch address from the public URL of this installation', async () => {
    const getBranchAddress = await load('https://backend.example.com')
    expect(getBranchAddress('main', true)).toEqual({
      subdomain: 'main.backend.example.com',
      apiUrl: 'https://backend.example.com',
    })
  })

  it('gives every other branch a preview subdomain', async () => {
    const getBranchAddress = await load('https://backend.example.com')
    expect(getBranchAddress('New-Pricing')).toEqual({
      subdomain: 'new-pricing-preview.backend.example.com',
      apiUrl: 'https://new-pricing-preview.backend.example.com',
    })
  })

  it('falls back to localhost and keeps its protocol when no public URL is set', async () => {
    const getBranchAddress = await load('')
    expect(getBranchAddress('dev').apiUrl).toBe('http://dev-preview.localhost:8000')
  })
})

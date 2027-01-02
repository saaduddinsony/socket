import { afterEach, describe, expect, it, vi } from 'vitest'

import { brandImageFor, brandScript, readBrand } from './brand'

afterEach(() => vi.unstubAllEnvs())

describe('the brand of a server', () => {
  it('is Socket while nothing is set', () => {
    expect(readBrand()).toEqual({ name: null, link: null })
    for (const path of ['/img/socket-light-logo.svg', '/favicon/favicon.ico', '/favicon.ico']) expect(brandImageFor(path)).toBeNull()
  })

  it('takes web addresses only, and one logo for both themes', () => {
    vi.stubEnv('SOCKET_BRAND_LOGO', 'https://host.example/logo.svg')
    vi.stubEnv('SOCKET_BRAND_ICON', 'file:///etc/passwd')
    vi.stubEnv('SOCKET_BRAND_LINK_URL', 'javascript:alert(1)')
    expect(brandImageFor('/img/socket-light-logo.svg')).toBe('logo-light')
    expect(brandImageFor('/img/socket-dark-logo.svg')).toBe('logo-dark')
    expect(brandImageFor('/favicon/favicon.ico')).toBeNull()
    expect(brandImageFor('/img/socket-logo.svg')).toBeNull()
    expect(readBrand().link).toBeNull()
  })

  it('never ends its own script', () => {
    vi.stubEnv('SOCKET_BRAND_NAME', '</script><script>alert(1)')
    expect(brandScript()).not.toContain('<')
  })
})

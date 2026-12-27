import { describe, expect, it } from 'vitest'

import { generateAuthMenu, GenerateAuthMenuOptions } from './AuthLayout.utils'

const allFeaturesEnabled: GenerateAuthMenuOptions = {
  ref: 'test-ref',
  isPlatform: true,
  showOverview: true,
  features: {
    signInProviders: true,
    rateLimits: true,
    emails: true,
    multiFactor: true,
    attackProtection: true,
    performance: true,
    passkeys: true,
  },
}

const allFeaturesDisabled: GenerateAuthMenuOptions = {
  ref: 'test-ref',
  isPlatform: true,
  showOverview: false,
  features: {
    signInProviders: false,
    rateLimits: false,
    emails: false,
    multiFactor: false,
    attackProtection: false,
    performance: false,
    passkeys: true,
  },
}

function flatItemNames(menu: ReturnType<typeof generateAuthMenu>): string[] {
  return menu.flatMap((group) => group.items.map((item) => item.name))
}

function findItem(menu: ReturnType<typeof generateAuthMenu>, name: string) {
  for (const group of menu) {
    const item = group.items.find((i) => i.name === name)
    if (item) return item
  }
  return undefined
}

describe('generateAuthMenu', () => {
  it('with all features enabled lists every page that works', () => {
    expect(flatItemNames(generateAuthMenu(allFeaturesEnabled))).toEqual([
      'Overview',
      'Users',
      'OAuth Apps',
      'Audit Log',
      'Email',
      'Policies',
      'Sign In / Providers',
      'Passkeys',
      'Company SSO',
      'OAuth Server',
      'Sessions',
      'Rate Limits',
      'Multi-Factor',
      'URL Configuration',
      'Auth Hooks',
      'Attack Protection',
    ])
  })

  it('with all features disabled shows only core items', () => {
    expect(flatItemNames(generateAuthMenu(allFeaturesDisabled))).toEqual([
      'Users',
      'OAuth Apps',
      'Audit Log',
      'Policies',
      'Passkeys',
      'Company SSO',
      'OAuth Server',
      'Sessions',
      'URL Configuration',
      'Auth Hooks',
    ])
  })

  // These pages only redirect: nothing behind them works yet
  it.each(['Audit Logs', 'Performance'])('does not link to %s', (name) => {
    expect(flatItemNames(generateAuthMenu(allFeaturesEnabled))).not.toContain(name)
  })

  it('shows Overview when showOverview is true', () => {
    const menu = generateAuthMenu({
      ...allFeaturesDisabled,
      showOverview: true,
    })
    expect(flatItemNames(menu)).toContain('Overview')
  })

  it('hides Overview when showOverview is false', () => {
    const menu = generateAuthMenu({
      ...allFeaturesEnabled,
      showOverview: false,
    })
    expect(flatItemNames(menu)).not.toContain('Overview')
  })

  it.each([
    ['signInProviders', 'Sign In / Providers'],
    ['rateLimits', 'Rate Limits'],
    ['emails', 'Email'],
    ['multiFactor', 'Multi-Factor'],
    ['attackProtection', 'Attack Protection'],
  ] as const)('feature flag %s toggles %s', (flag, itemName) => {
    const withEnabled = generateAuthMenu({
      ...allFeaturesDisabled,
      features: { ...allFeaturesDisabled.features, [flag]: true },
    })
    const withDisabled = generateAuthMenu({
      ...allFeaturesEnabled,
      features: { ...allFeaturesEnabled.features, [flag]: false },
    })

    expect(flatItemNames(withEnabled)).toContain(itemName)
    expect(flatItemNames(withDisabled)).not.toContain(itemName)
  })

  it('generates correct URLs using the ref parameter', () => {
    const menu = generateAuthMenu({ ...allFeaturesEnabled, ref: 'my-project' })
    const users = findItem(menu, 'Users')
    const email = findItem(menu, 'Email')

    expect(users?.url).toBe('/project/my-project/auth/users')
    expect(email?.url).toBe('/project/my-project/auth/templates')
  })
})

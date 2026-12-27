import { describe, expect, it } from 'vitest'

import { buildCapabilities, type CapabilityFacts } from './capabilities'
import { BUNDLE_FORMAT, CONTRACT_VERSION } from './version'

const facts: CapabilityFacts = {
  ref: 'default',
  ownStack: false,
  databaseVersion: '15.8',
  extensions: ['vector', 'pgcrypto'],
  auth: { disable_signup: true, external: { email: true, anonymous_users: false, github: false } },
  storageUp: true,
}

const status = (input: CapabilityFacts, feature: string) =>
  buildCapabilities(input).features[feature].status

describe('the capabilities document', () => {
  it('names the contract, the edition, the engine and the bundle formats', () => {
    const document = buildCapabilities(facts)
    expect(document).toMatchObject({
      contract: CONTRACT_VERSION,
      edition: 'full',
      project: { ref: 'default' },
      engine: { database: 'postgres', version: '15.8', extensions: ['pgcrypto', 'vector'] },
      bundle: { writes: BUNDLE_FORMAT },
    })
    expect(document.bundle.reads).toContain(BUNDLE_FORMAT)
  })

  it('gives every feature a status, and a reason when it is missing', () => {
    for (const [id, feature] of Object.entries(buildCapabilities(facts).features)) {
      expect(['native', 'emulated', 'stored', 'unavailable'], id).toContain(feature.status)
      if (feature.status === 'unavailable') expect(feature.note, id).toBeTruthy()
    }
  })

  it('follows the Auth settings', () => {
    expect(status(facts, 'auth.signup')).toBe('unavailable')
    expect(status(facts, 'auth.anonymous')).toBe('unavailable')
    expect(status(facts, 'auth.oauth')).toBe('unavailable')
    const open: CapabilityFacts = {
      ...facts,
      auth: { disable_signup: false, external: { email: true, anonymous_users: true, github: true } },
    }
    expect(status(open, 'auth.signup')).toBe('native')
    expect(status(open, 'auth.anonymous')).toBe('native')
    expect(status(open, 'auth.oauth')).toBe('native')
  })

  it('does not count email or phone as a sign-in provider', () => {
    const emailOnly = { ...facts, auth: { external: { email: true, phone: true } } }
    expect(status(emailOnly, 'auth.oauth')).toBe('unavailable')
  })

  it('reports Auth and storage that do not answer', () => {
    const down = { ...facts, auth: null, storageUp: false }
    for (const id of ['auth.password', 'auth.admin', 'admin.users', 'storage', 'storage.signed_urls']) {
      expect(status(down, id), id).toBe('unavailable')
    }
    expect(status(down, 'rest')).toBe('native')
  })

  it('follows the installed extensions', () => {
    expect(status(facts, 'database.vector')).toBe('native')
    expect(status(facts, 'database.cron')).toBe('unavailable')
    expect(status({ ...facts, extensions: ['pg_cron'] }, 'database.cron')).toBe('native')
  })

  it('offers Realtime and image resizing to a project with its own stack while their switch is on', () => {
    const own = { ...facts, ref: 'acmeshop', ownStack: true }
    expect(buildCapabilities(own).project.ref).toBe('acmeshop')
    const realtime = ['realtime.broadcast', 'realtime.presence', 'realtime.postgres_changes']
    for (const id of [...realtime, 'storage.image_transform']) {
      expect(status(own, id), id).toBe('unavailable')
      expect(status({ ...own, services: { realtime: false, images: false } }, id), id).toBe(
        'unavailable'
      )
    }
    const on = { ...own, services: { realtime: true, images: true } }
    for (const id of [...realtime, 'storage.image_transform']) {
      expect(status(on, id), id).toBe('native')
    }
    // One switch does not open the other
    expect(status({ ...own, services: { realtime: true } }, 'storage.image_transform')).toBe(
      'unavailable'
    )
    expect(status(own, 'rest')).toBe('native')
    expect(status(own, 'admin.export')).toBe('native')
  })

  it('does not ask the default project for switches', () => {
    expect(status({ ...facts, services: {} }, 'realtime.broadcast')).toBe('native')
    expect(status({ ...facts, services: {} }, 'storage.image_transform')).toBe('native')
  })
})

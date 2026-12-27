import { describe, expect, it } from 'vitest'

import { defaultProjectOnlyFeature, heldBackPage, pageService } from './DefaultProjectOnlyState'

describe('defaultProjectOnlyFeature', () => {
  it('names the feature of a page that only covers the default project', () => {
    expect(defaultProjectOnlyFeature('/project/[ref]/compute')).toBe('Compute')
    expect(defaultProjectOnlyFeature('/project/[ref]/settings/knowledge-retrieval')).toBe(
      'Knowledge base settings'
    )
    expect(defaultProjectOnlyFeature('/project/[ref]/agents/[id]')).toBe('Agents')
  })

  it('leaves the pages that read from the project itself alone', () => {
    for (const page of [
      '/project/[ref]',
      '/project/[ref]/editor',
      '/project/[ref]/sql/[id]',
      '/project/[ref]/auth/users',
      '/project/[ref]/storage/files',
      '/project/[ref]/database/tables',
      '/project/[ref]/database/import-export',
      '/project/[ref]/database/backups/scheduled',
      '/project/[ref]/settings/general',
      '/project/[ref]/settings/api-keys',
    ]) {
      expect(defaultProjectOnlyFeature(page)).toBeUndefined()
    }
  })
})

describe('heldBackPage', () => {
  it('opens the pages of a service that is switched on for the project', () => {
    expect(heldBackPage('/project/[ref]/realtime/inspector', { realtime: true })).toBeUndefined()
    expect(heldBackPage('/project/[ref]/agents/[id]', { ai: true })).toBeUndefined()
    expect(heldBackPage('/project/[ref]/settings/llm-keys', { ai: true })).toBeUndefined()
  })

  it('says which switch a page is waiting for', () => {
    for (const services of [undefined, null, {}, { realtime: true, ai: false }] as Array<Record<string, boolean> | null | undefined>) {
      expect(heldBackPage('/project/[ref]/knowledge-bases', services)).toEqual({
        feature: 'Knowledge bases',
        service: 'ai',
        serviceLabel: 'AI',
      })
    }
    expect(heldBackPage('/project/[ref]/realtime/inspector', { ai: true })).toMatchObject({
      service: 'realtime',
      serviceLabel: 'Realtime',
    })
  })

  it('keeps the pages that no switch covers on the default project', () => {
    const all = { realtime: true, images: true, ai: true }
    expect(heldBackPage('/project/[ref]/compute', all)).toEqual({ feature: 'Compute' })
    // Reports are measured for every project
    expect(heldBackPage('/project/[ref]/observability/database', all)).toBeUndefined()
    expect(heldBackPage('/project/[ref]/observability/database', {})).toBeUndefined()
    expect(heldBackPage('/project/[ref]/branches', all)).toEqual({ feature: 'Branches' })
    expect(pageService('/project/[ref]/branches')).toBeUndefined()
  })

  it('leaves every other page alone', () => {
    expect(heldBackPage('/project/[ref]/editor', undefined)).toBeUndefined()
    expect(heldBackPage('/project/[ref]/settings/general', undefined)).toBeUndefined()
  })
})

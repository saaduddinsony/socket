import { describe, expect, it } from 'vitest'

import { defaultProjectOnlyFeature } from './DefaultProjectOnlyState'

describe('defaultProjectOnlyFeature', () => {
  it('names the feature of a page that only covers the default project', () => {
    expect(defaultProjectOnlyFeature('/project/[ref]/database/backups')).toBe('Backups')
    expect(defaultProjectOnlyFeature('/project/[ref]/observability/database')).toBe('Observability')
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
      '/project/[ref]/settings/general',
      '/project/[ref]/settings/api-keys',
    ]) {
      expect(defaultProjectOnlyFeature(page)).toBeUndefined()
    }
  })
})

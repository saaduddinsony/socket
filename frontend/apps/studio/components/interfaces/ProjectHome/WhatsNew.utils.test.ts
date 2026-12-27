import { describe, expect, it } from 'vitest'

import { extractHighlights, whatsNewFor } from './WhatsNew.utils'

const notes = [
  '### Features',
  '- **Backups**: restore each project on its own ([#6](https://example.com/6)) (538fc62)',
  '* Update from the dashboard (#12)',
  '',
  '### Fixes',
  '- `kong` forgets a restarted service sooner',
  'A paragraph that is not a list item.',
].join('\n')

describe('extractHighlights', () => {
  it('keeps list items as plain sentences', () => {
    expect(extractHighlights(notes)).toEqual([
      'Backups: restore each project on its own',
      'Update from the dashboard',
      'kong forgets a restarted service sooner',
    ])
  })

  it('stops at the limit', () => {
    expect(extractHighlights('- a\n- b\n- c', 2)).toEqual(['a', 'b'])
  })
})

describe('whatsNewFor', () => {
  const latest = { version: '1.1.0', notes }

  it('speaks once the browser has seen an older version', () => {
    expect(whatsNewFor({ current: '1.1.0', latest, seen: '1.0.0' })?.version).toBe('1.1.0')
  })

  it('stays quiet on a first visit', () => {
    expect(whatsNewFor({ current: '1.1.0', latest, seen: undefined })).toBeNull()
  })

  it('stays quiet when nothing changed', () => {
    expect(whatsNewFor({ current: '1.1.0', latest, seen: '1.1.0' })).toBeNull()
  })

  it('never shows the notes of a version that is not the one running', () => {
    expect(whatsNewFor({ current: '1.0.5', latest, seen: '1.0.0' })).toBeNull()
  })

  it('stays quiet without a version or without notes', () => {
    expect(whatsNewFor({ current: null, latest, seen: '1.0.0' })).toBeNull()
    expect(
      whatsNewFor({ current: '1.1.0', latest: { version: '1.1.0', notes: '' }, seen: '1.0.0' })
    ).toBeNull()
  })
})

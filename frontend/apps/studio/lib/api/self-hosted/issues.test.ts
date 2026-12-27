import { describe, expect, it } from 'vitest'

import type { Finding } from './health-checks'
import { planIssueChanges } from './issues'

const finding = (key: string, check: Finding['check'] = 'disk'): Finding => ({
  key,
  check,
  severity: 'warning',
  title: key,
  detail: '',
  projectRef: null,
  link: null,
})

const row = (key: string, check: Finding['check'], misses = 0) => ({
  id: `id-${key}`,
  key,
  check_name: check,
  misses,
})

describe('the issues list', () => {
  it('opens a new problem once and only updates it while it lasts', () => {
    const first = planIssueChanges([], [finding('disk:full')], ['disk'])
    expect(first.open.map((f) => f.key)).toEqual(['disk:full'])

    const second = planIssueChanges([row('disk:full', 'disk')], [finding('disk:full')], ['disk'])
    expect(second.open).toEqual([])
    expect(second.update.map((change) => change.id)).toEqual(['id-disk:full'])
    expect(second.end).toEqual([])
  })

  it('ends a problem only after it was gone twice in a row', () => {
    expect(planIssueChanges([row('disk:full', 'disk', 0)], [], ['disk'])).toMatchObject({
      miss: ['id-disk:full'],
      end: [],
    })
    expect(planIssueChanges([row('disk:full', 'disk', 1)], [], ['disk'])).toMatchObject({
      miss: [],
      end: ['id-disk:full'],
    })
  })

  it('ends nothing for a check that could not run', () => {
    const changes = planIssueChanges(
      [row('services:default-auth:stopped', 'services', 1), row('disk:full', 'disk', 1)],
      [],
      ['disk']
    )
    expect(changes.end).toEqual(['id-disk:full'])
    expect(changes.miss).toEqual([])
  })
})

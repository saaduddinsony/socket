import { describe, expect, it } from 'vitest'

import { buildFirstSteps, countDone, FIRST_STEPS_SQL } from './FirstStepsChecklist.utils'

const empty = { tables: 0, protected_tables: 0, policies: 0, users: 0 }
const doneKeys = (steps: ReturnType<typeof buildFirstSteps>) =>
  steps.filter((s) => s.done).map((s) => s.key)

describe('buildFirstSteps', () => {
  it('starts with nothing done on an empty project', () => {
    const steps = buildFirstSteps('abc', empty, false)
    expect(steps.map((s) => s.key)).toEqual(['table', 'access', 'keys', 'user'])
    expect(countDone(steps)).toBe(0)
  })

  it('ticks each step from the project itself', () => {
    expect(doneKeys(buildFirstSteps('abc', { ...empty, tables: 2 }, false))).toEqual(['table'])
    expect(doneKeys(buildFirstSteps('abc', { ...empty, users: 1 }, false))).toEqual(['user'])
    expect(doneKeys(buildFirstSteps('abc', empty, true))).toEqual(['keys'])
  })

  it('needs both row level security and a policy before access counts as decided', () => {
    const rlsOnly = { ...empty, tables: 1, protected_tables: 1 }
    expect(doneKeys(buildFirstSteps('abc', rlsOnly, false))).toEqual(['table'])
    const policyOnly = { ...empty, tables: 1, policies: 1 }
    expect(doneKeys(buildFirstSteps('abc', policyOnly, false))).toEqual(['table'])
    const both = { ...empty, tables: 1, protected_tables: 1, policies: 1 }
    expect(doneKeys(buildFirstSteps('abc', both, false))).toEqual(['table', 'access'])
  })

  it('links every step to a real page of this project', () => {
    for (const step of buildFirstSteps('abc', empty, false)) {
      expect(step.href.startsWith('/project/abc/')).toBe(true)
    }
  })
})

describe('FIRST_STEPS_SQL', () => {
  it('only reads, and never scans the whole users table', () => {
    expect(FIRST_STEPS_SQL).not.toMatch(/\b(insert|update|delete|drop|alter|create)\b/i)
    expect(FIRST_STEPS_SQL).toMatch(/from auth\.users limit 1/)
  })
})

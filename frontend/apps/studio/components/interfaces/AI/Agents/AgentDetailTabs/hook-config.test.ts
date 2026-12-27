import { describe, expect, it } from 'vitest'

import { describeRules, HookFormError, ruleCondition } from './hook-config'

// The pattern of the AI service: agentic/agent/rules.py, CONDITION_PATTERN
const CONDITION = /^(\w+)\s+(NOT\s+)?(CONTAINS|STARTS_WITH|MATCHES|IN)\s+(.+)$/

describe('rule hooks', () => {
  it.each([
    ['query', 'CONTAINS', 'drop table', "query CONTAINS 'drop table'"],
    ['query', 'NOT_CONTAINS', 'where', "query NOT CONTAINS 'where'"],
    [' url ', 'STARTS_WITH', 'http:', "url STARTS_WITH 'http:'"],
    ['output', 'MATCHES', '\\d{16}', "output MATCHES '\\d{16}'"],
    ['bucket', 'IN', 'a, b,,', 'bucket IN ["a","b"]'],
  ])('writes %s %s %s as the service reads it', (field, operator, value, condition) => {
    expect(ruleCondition(field, operator, value)).toBe(condition)
    expect(condition).toMatch(CONDITION)
  })

  it('says what is missing instead of saving a rule that never holds', () => {
    expect(() => ruleCondition('', 'CONTAINS', 'x')).toThrow(HookFormError)
    expect(() => ruleCondition('two words', 'CONTAINS', 'x')).toThrow(HookFormError)
    expect(() => ruleCondition('query', 'CONTAINS', ' ')).toThrow(HookFormError)
    expect(() => ruleCondition('query', 'IN', "it's, b")).toThrow(HookFormError)
  })

  it('shows one rule and several', () => {
    expect(describeRules({ condition: 'a CONTAINS 1' })).toBe('a CONTAINS 1')
    expect(describeRules({ rules: [{ condition: 'a IN [1]' }, { condition: 'b IN [2]' }] })).toBe(
      'a IN [1], b IN [2]'
    )
    expect(describeRules({})).toBe('')
  })
})

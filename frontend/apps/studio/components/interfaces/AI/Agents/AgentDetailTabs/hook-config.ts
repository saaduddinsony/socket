// What the AI service expects in the configuration of a hook, from what the form asks for.

export class HookFormError extends Error {}

const wordsOf = (operator: string) =>
  operator === 'NOT_CONTAINS' ? 'NOT CONTAINS' : operator

/** One condition of a rule, such as `query CONTAINS 'drop table'` */
export function ruleCondition(field: string, operator: string, value: string): string {
  const name = field.trim()
  if (!/^\w+$/.test(name)) {
    throw new HookFormError('Enter one field, such as query, without spaces')
  }
  if (!value.trim()) throw new HookFormError('Enter a value to compare with')
  if (operator !== 'IN') return `${name} ${wordsOf(operator)} '${value}'`

  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  // The service reads both kinds of quotes as the end of an item
  if (items.some((item) => /['"]/.test(item))) {
    throw new HookFormError('Values of a list cannot contain quotes')
  }
  return `${name} IN ${JSON.stringify(items)}`
}

/** The rules of a hook as text. Hooks made through the API can hold several. */
export function describeRules(config: Record<string, unknown>): string {
  const rules = Array.isArray(config.rules) ? config.rules : [config]
  return rules
    .map((rule) => (rule as { condition?: string } | null)?.condition ?? '')
    .filter(Boolean)
    .join(', ')
}

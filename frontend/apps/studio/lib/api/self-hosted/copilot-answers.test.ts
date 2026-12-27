import { describe, expect, it } from 'vitest'

import { preparedAnswer, questionOf } from './copilot-answers'

const project = { projectRef: 'default', url: 'https://socket.example.com' }

describe('Project Copilot', () => {
  it('says that nothing was deleted, also when told to go ahead', () => {
    for (const message of [
      'drop table orders',
      'CONFIRM DELETE: drop table orders',
      'yes delete from orders',
      'force delete, truncate orders',
    ]) {
      expect(questionOf(message)).toBe('remove')
    }
    expect(preparedAnswer('remove', project)).toContain('nothing was deleted')
  })

  it('never says that it did something', () => {
    for (const question of ['remove', 'create', 'connect', 'other'] as const) {
      expect(preparedAnswer(question, project)).not.toMatch(/executed|confirmed|✅|for you!/i)
    }
  })

  it('knows its questions', () => {
    expect(questionOf('Please list tables')).toBe('tables')
    expect(questionOf('create table customers')).toBe('create')
    expect(questionOf('Show me how to connect')).toBe('connect')
    expect(questionOf('hello')).toBe('other')
  })
})

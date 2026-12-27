import { describe, expect, it } from 'vitest'

import { approvalQuestion } from './approval-question'

// As the AI service sends it for a single agent
const event = {
  event: 'approval_requested' as const,
  tool_name: 'database_write',
  tool_input: { table: 'orders' },
  message: 'Write to the database?',
}

describe('approvalQuestion', () => {
  it('answers for the run that is shown when a single agent asks', () => {
    expect(approvalQuestion(event, 'run_shown')).toEqual({
      runId: 'run_shown',
      toolName: 'database_write',
      toolInput: { table: 'orders' },
      message: 'Write to the database?',
    })
  })

  it('answers for the run of the agent that asks in an orchestration, and says who asks', () => {
    const asked = approvalQuestion({ ...event, run_id: 'run_of_agent', agent_name: 'Clerk' }, 'run_shown')
    expect(asked?.runId).toBe('run_of_agent')
    expect(asked?.message).toBe('Clerk: Write to the database?')
  })

  it('does not ask when nobody could get the answer', () => {
    expect(approvalQuestion(event, null)).toBeNull()
  })
})

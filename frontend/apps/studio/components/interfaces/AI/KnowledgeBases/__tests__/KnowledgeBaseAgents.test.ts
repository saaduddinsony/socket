import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listAgents, listAssignments } = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listAssignments: vi.fn(),
}))

vi.mock('@/lib/ai-api', () => ({
  agentsApi: { list: listAgents },
  agentKBApi: { list: listAssignments },
  hasAiAuth: () => true,
}))
vi.mock('@/hooks/ai/useProjectSupabaseClient', () => ({
  useProjectSupabaseClient: () => ({ token: 't', ref: 'abc', isReady: true }),
}))

import { findAgentsUsingKnowledgeBase } from '../KnowledgeBaseAgents'

const agent = (id: string) => ({ id, name: id, model: 'm' })

describe('findAgentsUsingKnowledgeBase', () => {
  beforeEach(() => {
    listAgents.mockReset()
    listAssignments.mockReset()
  })

  it('returns only the agents assigned to the knowledge base', async () => {
    listAgents.mockResolvedValue({ items: [agent('a'), agent('b')], total: 2 })
    listAssignments.mockImplementation(async (_t, _r, id: string) => ({
      knowledge_bases: id === 'b' ? [{ knowledge_base_id: 'kb1' }] : [{ knowledge_base_id: 'kb2' }],
    }))

    const result = await findAgentsUsingKnowledgeBase('t' as never, 'abc', 'kb1')
    expect(result.agents.map((a) => a.id)).toEqual(['b'])
    expect(result.partial).toBe(false)
  })

  it('leaves out an agent whose assignments fail to load, and keeps the rest', async () => {
    listAgents.mockResolvedValue({ items: [agent('a'), agent('b')], total: 2 })
    listAssignments.mockImplementation(async (_t, _r, id: string) => {
      if (id === 'a') throw new Error('boom')
      return { knowledge_bases: [{ knowledge_base_id: 'kb1' }] }
    })

    const result = await findAgentsUsingKnowledgeBase('t' as never, 'abc', 'kb1')
    expect(result.agents.map((a) => a.id)).toEqual(['b'])
  })

  it('says when the project has more agents than were checked', async () => {
    listAgents.mockResolvedValue({ items: [agent('a')], total: 120 })
    listAssignments.mockResolvedValue({ knowledge_bases: [] })

    const result = await findAgentsUsingKnowledgeBase('t' as never, 'abc', 'kb1')
    expect(result.partial).toBe(true)
  })
})

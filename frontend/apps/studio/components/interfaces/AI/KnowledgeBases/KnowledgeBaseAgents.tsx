import Link from 'next/link'
import { Fragment, useEffect, useState } from 'react'

import { EntityLink } from '@/components/interfaces/AI/Shared/EntityLink'
import { useProjectSupabaseClient } from '@/hooks/ai/useProjectSupabaseClient'
import { agentKBApi, agentsApi, hasAiAuth, type AgentListItem } from '@/lib/ai-api'

// Each agent's assignments are a request of their own, so the lookup stops at
// this many agents and says so instead of silently missing one.
export const MAX_AGENTS_CHECKED = 50

export interface KnowledgeBaseAgentsResult {
  agents: AgentListItem[]
  /** True when the project has more agents than were checked. */
  partial: boolean
}

export async function findAgentsUsingKnowledgeBase(
  token: Parameters<typeof agentsApi.list>[0],
  ref: string,
  kbId: string
): Promise<KnowledgeBaseAgentsResult> {
  const list = await agentsApi.list(token, ref, { limit: MAX_AGENTS_CHECKED })
  const assignments = await Promise.all(
    list.items.map((agent) =>
      agentKBApi
        .list(token, ref, agent.id)
        .then((res) => res.knowledge_bases.some((kb) => kb.knowledge_base_id === kbId))
        .catch(() => false)
    )
  )
  return {
    agents: list.items.filter((_, i) => assignments[i]),
    partial: list.total > list.items.length,
  }
}

/** "Used by" line under a knowledge base's title: the agents that search it. */
export function KnowledgeBaseAgents({ kbId }: { kbId: string }) {
  const { token, ref, isReady } = useProjectSupabaseClient()
  const [result, setResult] = useState<KnowledgeBaseAgentsResult | null>(null)

  useEffect(() => {
    if (!isReady || !hasAiAuth(token) || !ref) return
    let cancelled = false
    findAgentsUsingKnowledgeBase(token, ref, kbId)
      .then((res) => {
        if (!cancelled) setResult(res)
      })
      .catch(() => {
        // The line is a convenience; the page works without it.
      })
    return () => {
      cancelled = true
    }
  }, [isReady, token, ref, kbId])

  if (!result) return null

  return (
    <p className="-mt-3 mb-6 text-sm text-foreground-light">
      {result.agents.length === 0 ? (
        <>
          No agent searches this knowledge base yet. Assign it from an agent&apos;s Knowledge
          Bases tab in{' '}
          <Link
            href={`/project/${ref}/agents`}
            className="text-foreground underline decoration-foreground-muted/50 underline-offset-4 hover:decoration-foreground"
          >
            Agents
          </Link>
          .
        </>
      ) : (
        <>
          Used by{' '}
          {result.agents.map((agent, i) => (
            <Fragment key={agent.id}>
              {i > 0 && ', '}
              <EntityLink
                href={`/project/${ref}/agents/${agent.id}`}
                kind="Agent"
                preview={[
                  { label: 'Model', value: agent.model || '—' },
                  { label: 'Runs', value: (agent.total_runs ?? 0).toLocaleString() },
                  {
                    label: 'Last run',
                    value: agent.last_run_at
                      ? new Date(agent.last_run_at).toLocaleDateString()
                      : 'Never',
                  },
                ]}
              >
                {agent.name}
              </EntityLink>
            </Fragment>
          ))}
          {result.partial && ` (first ${MAX_AGENTS_CHECKED} agents checked)`}
        </>
      )}
    </p>
  )
}

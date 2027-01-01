import type { StreamRunEvent } from '@/lib/ai-api'

export interface ApprovalQuestion {
  runId: string
  /** Which question of the run this is, where the server names it; echoed back so an answer names the exact gate */
  approvalId?: string
  toolName: string
  toolInput: Record<string, unknown>
  message: string
}

/**
 * What a person is asked when a run waits for an approval, and which run gets the answer.
 *
 * Only an agent of an orchestration names its own run in the event. For a single agent it is
 * the run that is being shown, whose id came with the start of the stream.
 */
export function approvalQuestion(
  event: Extract<StreamRunEvent, { event: 'approval_requested' }>,
  shownRunId: string | null
): ApprovalQuestion | null {
  const runId = event.run_id ?? shownRunId
  if (!runId) return null
  return {
    runId,
    approvalId: event.approval_id,
    toolName: event.tool_name,
    toolInput: event.tool_input,
    message: event.agent_name ? `${event.agent_name}: ${event.message}` : event.message,
  }
}

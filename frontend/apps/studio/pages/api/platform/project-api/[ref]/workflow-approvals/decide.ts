import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { IS_PLATFORM } from '@/lib/constants'
import {
  callAiService,
  deciderFromRequest,
  mintAssertion,
} from '@/lib/api/self-hosted/workflow-approvals'

// Approve or deny a waiting workflow run. Resolves the signed-in member + their current role from
// the dashboard session and hands {user_id, roles} to the AI service, which decides whether this
// person may answer (first answer wins) and resumes the run.
export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const ref = Array.isArray(req.query.ref) ? req.query.ref[0] : req.query.ref
  const { workflowId, executionId, approvalId, decision, reason } = req.body || {}
  if (!ref || !workflowId || !executionId || !approvalId || !decision) {
    return res.status(400).json({
      error: { message: 'workflowId, executionId, approvalId and decision are required' },
    })
  }

  const normalized = String(decision).toLowerCase()
  if (normalized !== 'approve' && normalized !== 'deny') {
    return res.status(400).json({ error: { message: "decision must be 'approve' or 'deny'" } })
  }

  const who = await deciderFromRequest(req, ref)
  if (!who.ok) return res.status(who.status).json({ error: { message: who.message } })

  // Read the current frozen snapshot's hash from the AI service, so the signed statement ties this
  // decision to the exact snapshot the approver is acting on (the server reads it; the browser never
  // supplies it). A swapped or stale snapshot then no longer matches and the run refuses to resume.
  const stateResp = await callAiService(
    `workflows/${workflowId}/executions/${executionId}/state`,
    'GET'
  )
  const pending = (stateResp.json as { pending_approval?: { snapshot_hash?: string | null } } | null)
    ?.pending_approval
  const snap = pending?.snapshot_hash ?? null

  // The decider and the decision travel as a signed statement, not as a trusted body field, so the
  // AI service cannot be made to approve by any caller who lacks the signing key.
  const assertion = await mintAssertion({
    act: 'decide',
    approval_id: approvalId,
    execution_id: executionId,
    workflow_id: workflowId,
    user_id: who.decider.user_id,
    roles: who.decider.roles,
    decision: normalized,
    snap,
  })
  if (!assertion) {
    return res.status(503).json({ error: { message: 'Approval signing key is unavailable' } })
  }

  const { status, json } = await callAiService(
    `workflows/${workflowId}/executions/${executionId}/approvals/${approvalId}/decide`,
    'POST',
    { assertion, reason: reason ?? null }
  )
  return res.status(status).json(json)
}

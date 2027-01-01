import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { IS_PLATFORM } from '@/lib/constants'
import {
  callAiService,
  deciderFromRequest,
  mintAssertion,
} from '@/lib/api/self-hosted/workflow-approvals'

// Cancel a run that is waiting for an approval. Requires a signed-in member (its pending approval is
// voided and it will not resume).
export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const ref = Array.isArray(req.query.ref) ? req.query.ref[0] : req.query.ref
  const { workflowId, executionId } = req.body || {}
  if (!ref || !workflowId || !executionId) {
    return res.status(400).json({ error: { message: 'workflowId and executionId are required' } })
  }

  const who = await deciderFromRequest(req, ref)
  if (!who.ok) return res.status(who.status).json({ error: { message: who.message } })

  const assertion = await mintAssertion({
    act: 'cancel',
    approval_id: '',
    execution_id: executionId,
    workflow_id: workflowId,
    user_id: who.decider.user_id,
    roles: who.decider.roles,
  })
  if (!assertion) {
    return res.status(503).json({ error: { message: 'Approval signing key is unavailable' } })
  }

  const { status, json } = await callAiService(
    `workflows/${workflowId}/executions/${executionId}/cancel`,
    'POST',
    { assertion }
  )
  return res.status(status).json(json)
}

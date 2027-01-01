// Answering a workflow approval needs the person's identity and their role AT THE MOMENT OF THE
// ANSWER — the project-api proxy forwards only the service_role credential and tells the AI service
// nothing about who is asking, so these routes resolve the signed-in member from the dashboard
// session and pass {user_id, roles} to the AI service, which makes the actual authorization
// decision. This mirrors the self-host pattern in project-api/[ref]/[...path].ts for talking to the
// local AI service with the server-held service key.

import { createHmac } from 'node:crypto'

import type { NextApiRequest } from 'next'

import { DASHBOARD_SESSION_COOKIE } from './dashboard-auth'
import { callerAddresses, LOCKED_MESSAGE } from './login-guard'
import { stackEnv } from './project-stack'
import { resolveCaller } from './team/resolve'
import { roleForProject } from './team/request'
import { roleName } from './team/roles'
import { approvalKey } from './approval-key'

export interface Decider {
  user_id: string
  roles: string[]
}

// A statement the AI service will accept for an approval decision — approval/person/roles/decision/
// expiry — signed with a key only the backend and this server hold. Short-lived; the approval's
// pending-conditional decide makes it single-use in effect.
export interface SignedAssertion {
  payload: string
  sig: string
}

const ASSERTION_AUD = 'workflow-approval'
const ASSERTION_TTL_SECONDS = 120


/** Mint a signed decider statement, or null when the signing key cannot be read.
 *
 * act "decide"/"cancel" answer a specific pending approval, so they bind approval_id and
 * execution_id. act "initiate" records who STARTED a run, minted at execute time before any
 * approval or execution id exists, so it binds only the workflow (and the member); the AI service
 * uses it to decide who may not self-approve later. */
export async function mintAssertion(claim: {
  act: 'decide' | 'cancel' | 'initiate'
  approval_id?: string
  execution_id?: string
  workflow_id: string
  user_id: string
  roles: string[]
  decision?: string
  // For a decide: the hash of the frozen snapshot the approver was shown (from the state route).
  // The AI service ties the decision to this exact snapshot before resuming.
  snap?: string | null
}): Promise<SignedAssertion | null> {
  const key = approvalKey()
  if (!key) return null
  const payloadObj: Record<string, unknown> = {
    aud: ASSERTION_AUD,
    act: claim.act,
    workflow_id: claim.workflow_id,
    user_id: claim.user_id,
    roles: claim.roles,
    exp: Math.floor(Date.now() / 1000) + ASSERTION_TTL_SECONDS,
  }
  if (claim.approval_id !== undefined) payloadObj.approval_id = claim.approval_id
  if (claim.execution_id !== undefined) payloadObj.execution_id = claim.execution_id
  if (claim.decision !== undefined) payloadObj.decision = claim.decision
  if (claim.snap !== undefined && claim.snap !== null) payloadObj.snap = claim.snap
  const payload = JSON.stringify(payloadObj)
  const sig = createHmac('sha256', key).update(payload).digest('hex')
  return { payload, sig }
}

type DeciderResult =
  | { ok: true; decider: Decider }
  | { ok: false; status: number; message: string }

/** Who is answering, with their current role for this project. Null role -> no project role now. */
export async function deciderFromRequest(
  req: NextApiRequest,
  projectRef: string
): Promise<DeciderResult> {
  const resolved = await resolveCaller({
    session: req.cookies[DASHBOARD_SESSION_COOKIE],
    authorization: String(req.headers.authorization ?? ''),
    addresses: callerAddresses(req.headers['x-forwarded-for'], req.socket?.remoteAddress),
  })
  if (resolved.kind === 'locked') return { ok: false, status: 429, message: LOCKED_MESSAGE }
  if (resolved.kind === 'unavailable')
    return { ok: false, status: 503, message: 'The database is not answering' }
  if (resolved.kind === 'none')
    return { ok: false, status: 401, message: resolved.reason ?? 'Sign in to answer this approval' }

  const { caller } = resolved
  const role = await roleForProject(caller.id, projectRef)
  return { ok: true, decider: { user_id: caller.id, roles: role ? [roleName(role)] : [] } }
}

/** Call the local AI service with the server-held service_role key (same shape as the proxy). */
export async function callAiService(
  subpath: string,
  method: 'GET' | 'POST',
  body?: unknown
): Promise<{ status: number; json: unknown }> {
  const serviceKey = stackEnv().SUPABASE_SERVICE_KEY
  const supabaseUrl = stackEnv().SUPABASE_URL
  if (!serviceKey || !supabaseUrl) {
    return { status: 500, json: { error: { message: 'AI service is not configured' } } }
  }
  const resp = await fetch(`${supabaseUrl}/api/${subpath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let json: unknown = null
  try {
    json = await resp.json()
  } catch {
    json = null
  }
  return { status: resp.status, json }
}

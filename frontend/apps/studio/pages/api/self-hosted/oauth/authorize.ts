import type { NextApiRequest, NextApiResponse } from 'next'

import { publicIdOfProjectRef } from '@/lib/api/self-hosted/metadata'
import { approverOf, mayApprove } from '@/lib/api/self-hosted/oauth/approver'
import { neverStored, signInOrigin } from '@/lib/api/self-hosted/oauth/http'
import {
  approveAuthorizeRequest,
  AuthorizeError,
  consentNotes,
  denialUrl,
  readAuthorizeRequest,
} from '@/lib/api/self-hosted/oauth/server'
import { IDLE_DAYS } from '@/lib/api/self-hosted/oauth/store'
import { SCOPE_WRITE } from '@/lib/api/self-hosted/oauth/urls'
import { requireCaller } from '@/lib/api/self-hosted/team/request'

/**
 * Behind the dashboard login. The consent page asks it what an app wants (GET) and tells it
 * what the person decided (POST). The request is checked again on every call: what the page
 * sends back is never trusted to be what it was shown.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  neverStored(res)
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST')
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const origin = signInOrigin(req)
  const approver = approverOf(req)
  if (!origin || !approver) {
    return res.status(404).json({
      error: {
        message:
          'Signing in with Socket needs a dashboard login and an HTTPS address for this server.',
      },
    })
  }

  const sent = req.method === 'GET' ? req.query : (req.body?.request ?? {})
  try {
    const request = await readAuthorizeRequest(sent, origin)

    if (req.method === 'GET') {
      return res.status(200).json({
        app: {
          name: request.client.name,
          kind: request.client.kind,
          host: request.client.host,
        },
        ...consentNotes(request),
        project: {
          ref: await publicIdOfProjectRef(request.projectRef),
          name: request.projectName,
        },
        asksToWrite: request.scopes.includes(SCOPE_WRITE),
        mayApproveRead: mayApprove(approver, request.projectRef, false),
        mayApproveWrite: mayApprove(approver, request.projectRef, true),
        idleDays: IDLE_DAYS,
        signedInAs: approver.label,
      })
    }

    if (req.body?.decision === 'deny') {
      return res.status(200).json({ redirect_to: denialUrl(request, origin) })
    }
    if (req.body?.decision !== 'allow') {
      return res.status(400).json({ error: { message: 'decision must be allow or deny' } })
    }
    // Record the member who approved this, so a removed owner's connected apps can be found later.
    // If the login cannot be resolved the connection is still made; its maker reads as unknown.
    const caller = await requireCaller(req).catch(() => null)
    const redirectTo = await approveAuthorizeRequest(request, origin, approver, {
      write: req.body?.write === true,
      maker: caller ? { id: caller.id, email: caller.email } : undefined,
    })
    return res.status(200).json({ redirect_to: redirectTo })
  } catch (error) {
    if (error instanceof AuthorizeError) {
      return res.status(400).json({ error: { message: error.message } })
    }
    console.error('Sign in with Socket: the consent step failed:', error)
    return res.status(500).json({
      error: { message: 'Socket could not read this sign-in request' },
    })
  }
}

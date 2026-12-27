import type { NextApiRequest, NextApiResponse } from 'next'

import { syncGatewayKeys } from '@/lib/api/self-hosted/metadata'
import { addBan, listBans, NetworkBanError, removeBans } from '@/lib/api/self-hosted/network-bans'
import { audit, ipOf, requireCaller, roleForProject, sendError } from '@/lib/api/self-hosted/team/request'
import { atLeast, ROLE } from '@/lib/api/self-hosted/team/roles'
import { TeamError } from '@/lib/api/self-hosted/team/team-error'
import { IS_PLATFORM } from '@/lib/constants'

// The addresses Kong is told to trust as proxies (the same variable the gateway reads). Banning
// one of these would turn away the proxy itself, so the validator refuses them.
const trustedProxies = () =>
  (process.env.SOCKET_TRUSTED_IPS ?? process.env.SOCKET_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

const refOf = (req: NextApiRequest) =>
  Array.isArray(req.query.ref) ? req.query.ref[0] : (req.query.ref as string)

// Push the change to the gateway now, so the ban takes effect at once. The ban is already
// stored, so if the push fails it is logged and the next sync applies it; the request still
// succeeds.
const applyToGateway = () =>
  syncGatewayKeys().catch((error) => console.error('Could not update the gateway after a ban change:', error))

/**
 * The addresses turned away at a project's public gateway. Only an administrator or owner may
 * see or change them, and every change goes to the activity log. Adding, removing and listing
 * are here; the Supabase CLI reaches retrieve and delete through the management API instead.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (IS_PLATFORM) return res.status(404).json({ error: { message: 'Not found' } })

  try {
    const ref = refOf(req)
    const caller = await requireCaller(req)
    if (!caller.isServerLogin) {
      const role = await roleForProject(caller.id, ref)
      if (!atLeast(role, ROLE.ADMINISTRATOR)) {
        throw new TeamError(403, 'Only an administrator or owner can change network bans')
      }
    }

    if (req.method === 'GET') {
      return res.status(200).json({
        banned: await listBans(ref),
        // Shown in the dashboard so the limits are clear.
        coverage:
          "A ban blocks this project's own public API only — REST, auth, storage, functions and Realtime. " +
          'It never blocks the dashboard, /mcp or the management API, so a mistaken ban can always be undone here.',
      })
    }

    if (req.method === 'POST') {
      const result = await addBan(ref, req.body?.ip, {
        note: req.body?.note,
        createdBy: caller.id,
        requesterIp: ipOf(req),
        proxies: trustedProxies(),
      })
      audit(req, caller, { action: 'network_ban.added', detail: { cidr: result.cidr } })
      await applyToGateway()
      return res.status(201).json({
        ban: result,
        warning: result.hitsRequester
          ? "This range includes the address you're connecting from. The dashboard stays reachable, but the project's public API will refuse it."
          : undefined,
      })
    }

    if (req.method === 'DELETE') {
      const inputs = Array.isArray(req.body?.ips)
        ? req.body.ips
        : req.body?.ip
          ? [req.body.ip]
          : []
      const removed = await removeBans(ref, inputs)
      audit(req, caller, { action: 'network_ban.removed', detail: { count: removed } })
      await applyToGateway()
      return res.status(200).json({ removed })
    }

    res.setHeader('Allow', ['GET', 'POST', 'DELETE'])
    return res.status(405).json({ error: { message: 'Method not allowed' } })
  } catch (error) {
    if (error instanceof NetworkBanError) {
      return res.status(error.status).json({ error: { message: error.message } })
    }
    return sendError(res, error, req)
  }
}

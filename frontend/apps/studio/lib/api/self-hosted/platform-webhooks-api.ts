// The addresses the Webhooks pages call, for an organization and for a project alike.

import type { NextApiRequest, NextApiResponse } from 'next'

import {
  createEndpoint,
  deleteEndpoint,
  eventTypesFor,
  listDeliveries,
  listEndpoints,
  PLATFORM_EVENTS,
  regenerateSecret,
  retryDelivery,
  sendTestEvent,
  updateEndpoint,
  WebhookInputError,
  type WebhookOwner,
} from './platform-webhooks'

const fail = (res: NextApiResponse, status: number, message: string) =>
  res.status(status).json({ message, error: { message } })

const NOT_FOUND = 'This endpoint does not exist'

/**
 * `path` is what follows `/webhooks` in the address:
 *   (nothing)                  GET the endpoints, their deliveries and the events; POST a new endpoint
 *   <id>                       PATCH or DELETE an endpoint
 *   <id>/secret                POST: a new signing secret
 *   <id>/test                  POST: send a test event now
 *   deliveries/<id>/retry      POST: send a delivery again now
 */
export async function handleWebhooksRequest(
  req: NextApiRequest,
  res: NextApiResponse,
  owner: WebhookOwner
) {
  const path = ([] as string[]).concat(req.query.path ?? [])
  const method = req.method ?? 'GET'
  try {
    if (path.length === 0) {
      if (method === 'GET') {
        const [endpoints, deliveries] = await Promise.all([
          listEndpoints(owner),
          listDeliveries(owner),
        ])
        return res.status(200).json({
          endpoints,
          deliveries,
          eventTypes: eventTypesFor(owner.scope).map((type) => ({
            type,
            description: PLATFORM_EVENTS[type],
          })),
        })
      }
      if (method === 'POST') {
        return res.status(201).json(await createEndpoint(owner, req.body ?? {}))
      }
      res.setHeader('Allow', ['GET', 'POST'])
      return fail(res, 405, `Method ${method} Not Allowed`)
    }

    if (path[0] === 'deliveries' && path.length === 3 && path[2] === 'retry') {
      if (method !== 'POST') return fail(res, 405, `Method ${method} Not Allowed`)
      const delivery = await retryDelivery(owner, path[1])
      return delivery
        ? res.status(200).json(delivery)
        : fail(res, 404, 'This delivery does not exist')
    }

    const id = path[0]
    if (path.length === 1) {
      if (method === 'PATCH') {
        const endpoint = await updateEndpoint(owner, id, req.body ?? {})
        return endpoint ? res.status(200).json(endpoint) : fail(res, 404, NOT_FOUND)
      }
      if (method === 'DELETE') {
        return (await deleteEndpoint(owner, id))
          ? res.status(200).json({ removed: true })
          : fail(res, 404, NOT_FOUND)
      }
      res.setHeader('Allow', ['PATCH', 'DELETE'])
      return fail(res, 405, `Method ${method} Not Allowed`)
    }
    if (path.length === 2 && method === 'POST' && path[1] === 'secret') {
      const signingSecret = await regenerateSecret(owner, id)
      return signingSecret ? res.status(200).json({ signingSecret }) : fail(res, 404, NOT_FOUND)
    }
    if (path.length === 2 && method === 'POST' && path[1] === 'test') {
      const delivery = await sendTestEvent(owner, id)
      return delivery ? res.status(200).json(delivery) : fail(res, 404, NOT_FOUND)
    }
    return fail(res, 404, 'Not found')
  } catch (error) {
    if (error instanceof WebhookInputError) return fail(res, 400, error.message)
    return fail(res, 500, (error as Error).message || 'The webhooks could not be read')
  }
}

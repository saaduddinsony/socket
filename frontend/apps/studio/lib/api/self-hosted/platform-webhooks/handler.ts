// The addresses behind the Webhooks pages, the same ones for an organization and a project:
//
//   GET    …/webhooks                              endpoints and the events they can ask for
//   POST   …/webhooks                              new endpoint, answers its signing secret once
//   PUT    …/webhooks/{id}                         change it
//   DELETE …/webhooks/{id}
//   POST   …/webhooks/{id}/secret                  a new signing secret, answered once
//   POST   …/webhooks/{id}/test                    send a test message
//   GET    …/webhooks/{id}/deliveries              what was sent
//   POST   …/webhooks/{id}/deliveries/{id}/retry   send one of them again

import type { NextApiRequest, NextApiResponse } from 'next'

import { getSocketUserProfile } from '../metadata'
import { deliverDueMessages, sendTestEvent } from './deliver'
import { EVENT_TYPES } from './events'
import {
  createEndpoint,
  deleteEndpoint,
  listDeliveries,
  listEndpoints,
  regenerateSecret,
  requeueDelivery,
  updateEndpoint,
  WebhookError,
  type WebhookOwner,
} from './store'

export async function handleWebhooks(
  req: NextApiRequest,
  res: NextApiResponse,
  owner: WebhookOwner
) {
  const path = ([] as string[]).concat(req.query.path ?? [])
  const [endpointId, part, deliveryId, action] = path
  const route = `${req.method} ${[
    endpointId && ':id',
    part,
    deliveryId && ':delivery',
    ...path.slice(3),
  ]
    .filter(Boolean)
    .join('/')}`.trim()

  try {
    switch (route) {
      case 'GET':
        return res
          .status(200)
          .json({ endpoints: await listEndpoints(owner), eventTypes: EVENT_TYPES[owner.scope] })
      case 'POST': {
        const { primary_email: createdBy } = await getSocketUserProfile()
        return res.status(201).json(await createEndpoint(owner, req.body, createdBy))
      }
      case 'PUT :id':
        return res.status(200).json(await updateEndpoint(owner, endpointId, req.body))
      case 'DELETE :id':
        await deleteEndpoint(owner, endpointId)
        return res.status(200).json({ id: endpointId })
      case 'POST :id/secret':
        return res.status(200).json({ signingSecret: await regenerateSecret(owner, endpointId) })
      case 'POST :id/test':
        return res.status(202).json({ id: await sendTestEvent(owner, endpointId) })
      case 'GET :id/deliveries':
        return res.status(200).json({ deliveries: await listDeliveries(owner, endpointId) })
      case 'POST :id/deliveries/:delivery/retry':
        await requeueDelivery(owner, endpointId, deliveryId)
        void deliverDueMessages()
        return res.status(202).json({ id: deliveryId })
      default: {
        const known = path.length <= 4 && (path.length < 4 || action === 'retry')
        const message = known ? `Method ${req.method} Not Allowed` : 'Not found'
        return res.status(known ? 405 : 404).json({ message, error: { message } })
      }
    }
  } catch (error: any) {
    const status = error instanceof WebhookError ? error.status : 500
    const message = error?.message || 'The webhooks could not be reached right now'
    return res.status(status).json({ message, error: { message } })
  }
}

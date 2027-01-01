// What Socket can tell an app about, and what a message looks like.
//
// Messages follow the Standard Webhooks specification (standardwebhooks.com), so an app can
// check them with any of its libraries: `webhook-id`, `webhook-timestamp` and
// `webhook-signature` headers, and a body of `{ type, timestamp, data }`.

import crypto from 'node:crypto'

import type { SocketOrganization, SocketProject } from '../metadata'

export type WebhookScope = 'organization' | 'project'

const PROJECT_EVENTS = [
  'project.updated',
  'project.paused',
  'project.resumed',
  'project.transferred',
  'project.branch_created',
  'project.branch_deleted',
] as const

const ORGANIZATION_EVENTS = [
  'organization.updated',
  'organization.member_invited',
  'organization.member_removed',
  'project.created',
  'project.deleted',
  ...PROJECT_EVENTS,
] as const

/** Sent by the "Send test event" button only. Nobody subscribes to it. */
export const TEST_EVENT = 'webhook.test'

export type WebhookEventType = (typeof ORGANIZATION_EVENTS)[number]

/** What an endpoint of an organization, or of one project, can ask for. */
export const EVENT_TYPES: Record<WebhookScope, readonly WebhookEventType[]> = {
  organization: ORGANIZATION_EVENTS,
  project: PROJECT_EVENTS,
}

export const isProjectScopeEvent = (type: string) =>
  (PROJECT_EVENTS as readonly string[]).includes(type)

/** What a message says about a project. Never its keys or its password. */
export function projectData(
  project: Pick<SocketProject, 'ref' | 'slug' | 'name' | 'organization_id'> & { status?: string }
) {
  return {
    ref: project.slug || project.ref,
    internal_ref: project.ref,
    name: project.name,
    organization_id: Number(project.organization_id),
    ...(project.status ? { status: project.status } : {}),
  }
}

export function organizationData(organization: Pick<SocketOrganization, 'id' | 'name' | 'slug'>) {
  return { id: Number(organization.id), name: organization.name, slug: organization.slug }
}

/**
 * What a message says about a member or an invitation. The email and role, never the
 * invitation's token or link: Socket sends no invitation email, so the link is a secret that
 * lets whoever holds it join, and it must never leave in a webhook.
 */
export function memberData(member: {
  organization_id: number | string
  email: string
  role_id: number
}) {
  return {
    organization_id: Number(member.organization_id),
    email: member.email,
    role_id: member.role_id,
  }
}

/** The body as it is sent and signed. A retry sends the same characters again. */
export function eventBody(type: string, data: unknown, at = new Date()): string {
  return JSON.stringify({ type, timestamp: at.toISOString(), data })
}

const SECRET_PREFIX = 'whsec_'

export const newSigningSecret = () => SECRET_PREFIX + crypto.randomBytes(24).toString('base64')

/** The `webhook-signature` header: HMAC-SHA256 over `id.timestamp.body`. */
export function signMessage(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(SECRET_PREFIX, ''), 'base64')
  const signature = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`)
  return `v1,${signature.digest('base64')}`
}

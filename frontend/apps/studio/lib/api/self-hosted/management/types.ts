// What a route of the management API is made of (./api.ts).

import type { NextApiRequest } from 'next'

import type { AccessTokenGrant, AccessTokenPermission } from '../access-tokens'
import type { SocketOrganization, SocketProject } from '../metadata'

export class ManagementError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
    this.name = 'ManagementError'
  }
}

export type Context = {
  req: NextApiRequest
  grant: AccessTokenGrant
  params: Record<string, string>
  /** Set on routes under /projects/{ref} */
  project: SocketProject
  organizations: SocketOrganization[]
}

export type Answer =
  | { status?: number; body: unknown }
  /** Something other than JSON, such as the files of a function */
  | { status?: number; raw: { contentType: string; data: Buffer } }

export type Route = {
  method: string
  path: string
  /** What the token must allow. A function decides from the request, e.g. read or write SQL. */
  needs: AccessTokenPermission | ((req: NextApiRequest) => AccessTokenPermission)
  /** Answered for a paused project too, because it needs none of the project's services */
  whilePaused?: true
  handle: (context: Context) => Promise<Answer>
}

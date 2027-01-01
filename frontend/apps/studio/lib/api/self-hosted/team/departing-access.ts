// When somebody loses rights — removed, lowered to a smaller role, gone on their own, or a login
// that loses one organization but keeps another — the tokens they made and the apps they connected
// keep working. This gathers those, so a remaining owner can decide which to revoke. Nothing is
// revoked on its own: a running deployment may depend on one.
//
// A token or app is shown when it reaches what the person loses. The maker is read from its signed
// line: the ones genuinely theirs stand in one list; the ones with no recorded maker, and the ones
// whose maker line was altered in the database, stand apart, because neither can be blamed on them
// but neither can be ruled out either.

import { deleteAccessToken, levelOfPermissions, listAccessTokens } from '../access-tokens'
import { listConnections, revokeConnection } from '../oauth/store'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery as executeProjectQuery } from '../query'

/** Socket's own tables live in the default stack, like the rest of the control plane. */
const executeQuery = <T = unknown>(options: Parameters<typeof executeProjectQuery>[0]) =>
  runWithDefaultStack(() => executeProjectQuery<T>(options))

/** What the person loses: the whole dashboard, or the projects of one organization. */
export type DepartingScope = { all: true } | { projectRefs: string[] }

/**
 * The refs of the projects an organization holds now. Scopes a review to one organization, so an
 * administrator of it sees only what reaches its projects. Throws when the list cannot be read, so
 * a review is never narrowed by a database error into showing less than it should.
 */
export async function projectRefsOfOrganization(organizationId: number): Promise<string[]> {
  const { data, error } = await executeQuery<{ ref: string }>({
    query: `SELECT ref FROM _socket_metadata.projects WHERE organization_id = $1 AND removed_at IS NULL`,
    parameters: [organizationId],
  })
  if (error || !data) throw new Error("Could not read the organization's projects")
  return data.map((row) => row.ref)
}

/**
 * Whether a token reaches a project outside this scope. An all-projects token, or one spanning two
 * organizations, does. An administrator of one organization may see such a token but may not revoke
 * it, because revoking it could stop another organization's deployment.
 */
const reachesBeyondScope = (refs: string[] | null | undefined, scope: DepartingScope) =>
  'all' in scope ? false : refs == null ? true : refs.some((ref) => !scope.projectRefs.includes(ref))

export type DepartingItem = {
  kind: 'token' | 'app'
  id: number
  name: string
  /** A short line of what it reaches: a token's access level, or an app's project. */
  detail: string
  lastUsedAt: string | null
  /** Reaches projects outside this organization, so only someone who runs the server may revoke it. */
  reachesBeyond: boolean
}

export type DepartingAccess = {
  /** Genuinely made by the person who is losing rights. */
  madeByThem: DepartingItem[]
  /** No maker was recorded (made before this was kept). For an administrator only. */
  cantTell: DepartingItem[]
  /** A maker was recorded but its signature does not match: the row was altered. Administrator only. */
  recordChanged: DepartingItem[]
  /**
   * A token reaching this scope was made with the shared server login, which cannot be tied to one
   * person. When someone who may have known the shared password leaves, the dialog says so and that
   * the password should be changed. For an administrator only.
   */
  sharedLoginTokens: boolean
}

const tokenReaches = (refs: string[] | null | undefined, scope: DepartingScope) =>
  'all' in scope ? true : refs == null ? true : refs.some((ref) => scope.projectRefs.includes(ref))

const appReaches = (ref: string, scope: DepartingScope) =>
  'all' in scope ? true : scope.projectRefs.includes(ref)

/**
 * The tokens and apps that reach what `makerId` loses, in lists by how sure we are of who made them.
 * Items with a genuine maker who is someone else are left out: they are not this person's. The list
 * throws rather than read as empty when the database cannot be read, so "nothing left behind" is
 * never shown by mistake.
 *
 * `forAdministrator` tailors it to who is looking: an administrator sees all three lists and the
 * shared-login note; anyone else (a member who leaves on their own) sees only what they made
 * themselves, never other people's records.
 */
export async function reviewDepartingAccess(
  makerId: string,
  scope: DepartingScope,
  opts: { forAdministrator?: boolean } = {}
): Promise<DepartingAccess> {
  const forAdmin = opts.forAdministrator !== false
  const review: DepartingAccess = {
    madeByThem: [],
    cantTell: [],
    recordChanged: [],
    sharedLoginTokens: false,
  }
  const place = (
    maker: { state: string; id?: string; sharedLogin?: boolean },
    item: DepartingItem,
    fromToken: boolean
  ) => {
    if (maker.state === 'known') {
      if (maker.id === makerId) review.madeByThem.push(item)
      else if (forAdmin && fromToken && maker.sharedLogin) review.sharedLoginTokens = true
      return
    }
    if (!forAdmin) return
    if (maker.state === 'changed') review.recordChanged.push(item)
    else review.cantTell.push(item)
  }

  for (const token of await listAccessTokens({ orThrow: true })) {
    if (!tokenReaches(token.project_refs, scope)) continue
    place(
      token.maker,
      {
        kind: 'token',
        id: Number(token.id),
        name: token.name,
        detail: `${levelOfPermissions(token.permissions)} access`,
        lastUsedAt: token.last_used_at ?? null,
        reachesBeyond: reachesBeyondScope(token.project_refs, scope),
      },
      true
    )
  }
  for (const app of await listConnections()) {
    if (!appReaches(app.project_ref, scope)) continue
    // An app shown under an organization scope is tied to one of its projects, so it reaches no further.
    place(
      app.maker,
      {
        kind: 'app',
        id: Number(app.id),
        name: app.client_name,
        detail: `${app.scopes.includes('write') ? 'write' : 'read'} on ${app.project_ref}`,
        lastUsedAt: app.last_used_at ?? null,
        reachesBeyond: false,
      },
      false
    )
  }
  return review
}

/**
 * Whether a removal's review is shown as an administrator's. Someone leaving on their own is no
 * administrator from that moment, even if they were one, so they see only what they made; anyone
 * else removing a member sees every list only if they are an administrator of the organization.
 */
export const reviewAsAdministrator = (callerId: string, memberId: string, callerIsOrgAdmin: boolean) =>
  callerId !== memberId && callerIsOrgAdmin

/** Whether a review found anything at all for the person. */
export const reviewHasItems = (review: DepartingAccess) =>
  review.madeByThem.length + review.cantTell.length + review.recordChanged.length > 0

/**
 * The `kind:id` of every item in a review that this caller may revoke. A revoke may touch only
 * these, so it is bounded by the same scope and tailoring the caller's own review had: an
 * administrator of one organization cannot revoke another's token by sending its id, nor a token
 * that reaches beyond their own organization, because that id is not in this set.
 */
export const revocableIds = (review: DepartingAccess): Set<string> =>
  new Set(
    [...review.madeByThem, ...review.cantTell, ...review.recordChanged]
      .filter((item) => !item.reachesBeyond)
      .map((item) => `${item.kind}:${item.id}`)
  )

/**
 * Revokes the tokens and apps a remaining owner chose. Each is revoked on its own, so one failure
 * does not stop the rest; the count revoked is returned. The caller records the choice in the log.
 */
export async function revokeDepartingItems(
  items: { kind: 'token' | 'app'; id: number }[]
): Promise<{ revoked: number; failed: { kind: string; id: number }[] }> {
  let revoked = 0
  const failed: { kind: string; id: number }[] = []
  for (const item of items) {
    try {
      const done = item.kind === 'token' ? await deleteAccessToken(item.id) : await revokeConnection(item.id)
      if (done) revoked += 1
      else failed.push(item)
    } catch {
      failed.push(item)
    }
  }
  return { revoked, failed }
}

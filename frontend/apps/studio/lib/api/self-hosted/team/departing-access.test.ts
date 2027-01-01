import { beforeEach, describe, expect, it, vi } from 'vitest'

const listAccessTokens = vi.fn()
const listConnections = vi.fn()
const deleteAccessToken = vi.fn()
const revokeConnection = vi.fn()

vi.mock('../access-tokens', () => ({
  listAccessTokens: () => listAccessTokens(),
  deleteAccessToken: (id: number) => deleteAccessToken(id),
  levelOfPermissions: () => 'read',
}))
vi.mock('../oauth/store', () => ({
  listConnections: () => listConnections(),
  revokeConnection: (id: number) => revokeConnection(id),
}))

import {
  reviewAsAdministrator,
  reviewDepartingAccess,
  reviewHasItems,
  revocableIds,
  revokeDepartingItems,
} from './departing-access'

const known = (id: string) => ({ state: 'known', id, email: `${id}@acme.com`, sharedLogin: false })
const sharedLogin = { state: 'known', id: '00000000-0000-0000-0000-000000000001', email: null, sharedLogin: true }
const unknown = { state: 'unknown' as const }
const changed = { state: 'changed' as const }

const tok = (over: Record<string, unknown>) => ({
  id: 1,
  name: 'tok',
  last_used_at: null,
  permissions: ['projects_read'],
  project_refs: null as string[] | null,
  maker: known('u-alice'),
  ...over,
})
const app = (over: Record<string, unknown>) => ({
  id: 1,
  client_name: 'app',
  last_used_at: null,
  scopes: ['read'],
  project_ref: 'p1',
  maker: known('u-alice'),
  ...over,
})

beforeEach(() => {
  listAccessTokens.mockReset()
  listConnections.mockReset()
  deleteAccessToken.mockReset().mockResolvedValue(true)
  revokeConnection.mockReset().mockResolvedValue(true)
})

describe('reviewDepartingAccess', () => {
  it('sorts items into made-by-them, can’t-tell, and record-changed, and leaves out other people’s', async () => {
    listAccessTokens.mockResolvedValue([
      tok({ id: 1, maker: known('u-alice') }),
      tok({ id: 2, maker: unknown }),
      tok({ id: 3, maker: changed }),
      tok({ id: 4, maker: known('u-bob') }), // someone else's — not shown
    ])
    listConnections.mockResolvedValue([app({ id: 9, maker: known('u-alice') })])

    const review = await reviewDepartingAccess('u-alice', { all: true })
    expect(review.madeByThem.map((i) => `${i.kind}:${i.id}`)).toEqual(['token:1', 'app:9'])
    expect(review.cantTell.map((i) => i.id)).toEqual([2])
    expect(review.recordChanged.map((i) => i.id)).toEqual([3])
    expect(reviewHasItems(review)).toBe(true)
  })

  it('with an organization scope, shows only tokens and apps reaching its projects', async () => {
    listAccessTokens.mockResolvedValue([
      tok({ id: 1, project_refs: null }), // all projects → reaches
      tok({ id: 2, project_refs: ['p1'] }), // reaches
      tok({ id: 3, project_refs: ['p2'] }), // elsewhere → not
    ])
    listConnections.mockResolvedValue([
      app({ id: 8, project_ref: 'p1' }), // reaches
      app({ id: 9, project_ref: 'p2' }), // not
    ])

    const review = await reviewDepartingAccess('u-alice', { projectRefs: ['p1'] })
    expect(review.madeByThem.map((i) => `${i.kind}:${i.id}`)).toEqual(['token:1', 'token:2', 'app:8'])
  })

  it('is empty when nobody’s items reach the scope', async () => {
    listAccessTokens.mockResolvedValue([tok({ id: 1, project_refs: ['p2'] })])
    listConnections.mockResolvedValue([])
    const review = await reviewDepartingAccess('u-alice', { projectRefs: ['p1'] })
    expect(reviewHasItems(review)).toBe(false)
  })

  // Point 1 — two organisations: an administrator of org A (projects a1, a2) reviewing a departing
  // member sees what reaches A, but may revoke only what reaches nothing outside A. A token scoped to
  // org B alone is not shown; an all-projects token, or one spanning A and B, is shown but can't be
  // revoked by A's administrator — revoking it could stop B's deployment.
  it('an administrator of one organisation revokes only what reaches nothing outside it', async () => {
    listAccessTokens.mockResolvedValue([
      tok({ id: 1, project_refs: null }), // all projects → shown, but reaches beyond A
      tok({ id: 2, project_refs: ['a1'] }), // inside A → revocable
      tok({ id: 3, project_refs: ['b1'] }), // org B only → must not appear
      tok({ id: 4, project_refs: ['a1', 'b1'] }), // spans A and B → shown, reaches beyond A
    ])
    listConnections.mockResolvedValue([])
    const review = await reviewDepartingAccess('u-alice', { projectRefs: ['a1', 'a2'] }, { forAdministrator: true })
    expect(review.madeByThem.map((i) => i.id).sort()).toEqual([1, 2, 4]) // 3 (org B) not shown
    const beyond = Object.fromEntries(review.madeByThem.map((i) => [i.id, i.reachesBeyond]))
    expect(beyond).toEqual({ 1: true, 2: false, 4: true })
    const allowed = revocableIds(review)
    expect([...allowed].sort()).toEqual(['token:2']) // only the A-only token is revocable
  })

  // A server-organisation administrator has the whole dashboard: nothing reaches "beyond", so an
  // all-projects token is theirs to revoke.
  it('with the whole-dashboard scope, an all-projects token is revocable', async () => {
    listAccessTokens.mockResolvedValue([tok({ id: 1, project_refs: null })])
    listConnections.mockResolvedValue([])
    const review = await reviewDepartingAccess('u-alice', { all: true }, { forAdministrator: true })
    expect(review.madeByThem[0].reachesBeyond).toBe(false)
    expect(revocableIds(review).has('token:1')).toBe(true)
  })

  // Point 2 — whoever leaves on their own is read as a plain member, even an administrator.
  it('reads a self-leaver as a plain member, an administrator removing someone else as an admin', () => {
    expect(reviewAsAdministrator('u-alice', 'u-alice', true)).toBe(false) // self-leave, was an admin
    expect(reviewAsAdministrator('u-admin', 'u-bob', true)).toBe(true) // admin removes another
    expect(reviewAsAdministrator('u-bob', 'u-carol', false)).toBe(false) // not an admin
  })

  // Point 2 — a member who leaves on their own (not an administrator) sees only what they made.
  it('a member leaving on their own sees only their own, never the can’t-tell or changed lists', async () => {
    listAccessTokens.mockResolvedValue([
      tok({ id: 1, maker: known('u-alice') }),
      tok({ id: 2, maker: unknown }),
      tok({ id: 3, maker: changed }),
      tok({ id: 4, maker: sharedLogin }),
    ])
    listConnections.mockResolvedValue([])
    const review = await reviewDepartingAccess('u-alice', { all: true }, { forAdministrator: false })
    expect(review.madeByThem.map((i) => i.id)).toEqual([1])
    expect(review.cantTell).toEqual([])
    expect(review.recordChanged).toEqual([])
    expect(review.sharedLoginTokens).toBe(false) // the shared-login note is for an administrator
  })

  // Point 5 — tokens on the shared login are flagged so the dialog can say the password should change.
  it('flags shared-login tokens for an administrator, and keeps them out of the three lists', async () => {
    listAccessTokens.mockResolvedValue([tok({ id: 9, maker: sharedLogin })])
    listConnections.mockResolvedValue([])
    const review = await reviewDepartingAccess('u-alice', { all: true }, { forAdministrator: true })
    expect(review.sharedLoginTokens).toBe(true)
    expect(review.madeByThem).toEqual([]) // belongs to the shared login, not to one person
    expect(review.cantTell).toEqual([])
  })
})

describe('revokeDepartingItems', () => {
  it('revokes each chosen token and app and counts them, one failure not stopping the rest', async () => {
    deleteAccessToken.mockResolvedValueOnce(true)
    revokeConnection.mockResolvedValueOnce(false) // already gone
    const result = await revokeDepartingItems([
      { kind: 'token', id: 1 },
      { kind: 'app', id: 9 },
    ])
    expect(deleteAccessToken).toHaveBeenCalledWith(1)
    expect(revokeConnection).toHaveBeenCalledWith(9)
    expect(result.revoked).toBe(1)
    expect(result.failed).toEqual([{ kind: 'app', id: 9 }])
  })
})

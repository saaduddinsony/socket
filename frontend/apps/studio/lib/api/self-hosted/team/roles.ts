/** The four roles of an organization. A lower number can do more. */
export const ROLE = { OWNER: 1, ADMINISTRATOR: 2, DEVELOPER: 3, READ_ONLY: 4 } as const
export type Role = (typeof ROLE)[keyof typeof ROLE]

export const ROLE_NAMES: Record<Role, string> = {
  1: 'Owner',
  2: 'Administrator',
  3: 'Developer',
  4: 'Read-only',
}

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  1: 'Everything, including members, deleting the organization and updating the server',
  2: 'Projects, settings, keys and members, but not owners or the organization itself. In the organization that runs the server this reaches everything, so give it only to people you trust',
  3: 'Data, SQL, users, files and AI of projects with their own database, but no members or project settings. Reads along on the first project, which shares its database with Socket',
  4: 'Can open pages and settings, but cannot change anything, see secret keys, see table rows or run SQL',
}

export const isRole = (value: unknown): value is Role =>
  value === 1 || value === 2 || value === 3 || value === 4

export const roleName = (role: number | null | undefined) =>
  isRole(role) ? ROLE_NAMES[role] : 'No role'

/** True when `role` can do what `needed` can. */
export const atLeast = (role: number | null | undefined, needed: Role) =>
  isRole(role) && role <= needed

/** The id of the first organization, whose owners also run the server itself. */
export const SERVER_ORGANIZATION_ID = 1
export const SERVER_LOGIN_ID = '00000000-0000-0000-0000-000000000001'

/** Set by the proxy: the caller's role for the organization or project a request is about. */
export const ROLE_HEADER = 'x-socket-role'

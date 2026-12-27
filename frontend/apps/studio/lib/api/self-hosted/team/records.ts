/**
 * What makes a row about people believable. The tables are in the first project's database,
 * where SQL of that project reaches them, so a row that says who may sign in, who owns an
 * organization or which organization a project is in counts only with this server's signature.
 */
import { changingRecordIsGenuine, signChangingRecord } from '../server-keys'
import { SERVER_LOGIN_ID } from './roles'

export type AccountRecord = {
  id: string
  email: string
  username: string | null
  password_hash: string | null
  totp_secret: string | null
  totp_enabled_at: unknown
  sessions_valid_from_ms: string | number
  signature?: string | null
}

const accountFields = (row: AccountRecord) => [
  row.id,
  row.email,
  row.username ?? null,
  row.password_hash ?? null,
  row.totp_secret ?? null,
  !!row.totp_enabled_at,
  Number(row.sessions_valid_from_ms),
]

export const signAccount = (row: AccountRecord) =>
  signChangingRecord('dashboard-user', accountFields(row))

export const accountIsGenuine = (row: AccountRecord) =>
  changingRecordIsGenuine(row.signature, 'dashboard-user', accountFields(row))

export type MemberRecord = {
  organization_id: number
  gotrue_id: string | null
  role_id: number
  signature?: string | null
}

const memberFields = (row: MemberRecord) => [
  Number(row.organization_id),
  row.gotrue_id,
  Number(row.role_id),
]

export const signMember = (row: MemberRecord) =>
  signChangingRecord('organization-member', memberFields(row))

/** The server's own login owns every organization, whatever its rows say */
export const memberIsGenuine = (row: MemberRecord) =>
  row.gotrue_id === SERVER_LOGIN_ID ||
  changingRecordIsGenuine(row.signature, 'organization-member', memberFields(row))

export type ProjectPlace = {
  ref: string
  organization_id: number
  slug?: string | null
  previous_slugs?: string[] | null
  organization_signature?: string | null
}

/** The organization, and every ID that leads to the project: the rules look both up */
const placeFields = (row: ProjectPlace) => [
  row.ref,
  Number(row.organization_id),
  row.slug ?? null,
  [...(row.previous_slugs ?? [])].sort(),
]

export const signProjectPlace = (row: ProjectPlace) =>
  signChangingRecord('project-organization', placeFields(row))

export const projectPlaceIsGenuine = (row: ProjectPlace, options?: { evenIfRetired: boolean }) =>
  changingRecordIsGenuine(
    row.organization_signature,
    'project-organization',
    placeFields(row),
    options
  )

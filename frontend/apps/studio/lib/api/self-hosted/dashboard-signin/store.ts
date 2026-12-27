// Company sign-in for the dashboard: the one company identity provider a server trusts to sign
// people in, and the rules that say which address gets which role.
//
// It is a server-wide dashboard setting, not a project's. The client secret belongs to another
// company's account, so it is kept in Studio's own volume with the other integration keys (see
// integrations/secrets.ts), out of SQL, out of an access token's reach and out of database
// backups. The page never sees the secret, only that a provider is set. After a restore on
// another server it has to be set again, and the page says so.
//
// The shared username and password keep working whatever is set here, so nobody is ever locked
// out by a provider.

import fs from 'node:fs'
import path from 'node:path'

import { SettingsError } from '../project-settings'

const env: NodeJS.ProcessEnv = process.env
const FILE = '.socket-company-sign-in.json'

/** A provider that anyone can sign up at, where a domain rule also needs the organization. */
export type OrgClaim = 'hd' | 'tid'

export type Provider = {
  /** The issuer, exactly as discovery returned it (no trailing slash) */
  issuer: string
  clientId: string
  clientSecret: string
  authorizationEndpoint: string
  tokenEndpoint: string
  jwksUri: string
  /** Set when the provider is one anyone can sign up at (Google, Microsoft for all orgs) */
  orgClaim?: OrgClaim
  discoveredAt: string
}

export type DomainRule = {
  /** The part after the @, lower-case */
  domain: string
  /** Never administrator or owner: a first sign-in cannot grant those */
  role: 'read_only' | 'developer'
  /** For a provider anyone can sign up at: the organization the address must belong to */
  org?: string
}

export type CompanySignIn = {
  provider?: Provider
  domainRules: DomainRule[]
}

function file(): string | null {
  const folder = env.SOCKET_INTEGRATION_SECRETS_DIR || env.SNIPPETS_MANAGEMENT_FOLDER
  return folder ? path.join(folder, FILE) : null
}

export function readCompanySignIn(): CompanySignIn {
  const where = file()
  if (!where) return { domainRules: [] }
  try {
    const parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
    return {
      provider: parsed?.provider,
      domainRules: Array.isArray(parsed?.domainRules) ? parsed.domainRules : [],
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { domainRules: [] }
    // Treating a damaged file as empty would drop a working provider at the next save
    throw error
  }
}

export function writeCompanySignIn(value: CompanySignIn) {
  const where = file()
  if (!where) {
    throw new SettingsError(
      'This server has no folder to keep keys in. Update docker-compose.yml to the current release, which gives Studio one.',
      503
    )
  }
  const draft = `${where}.${process.pid}.tmp`
  try {
    fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(draft, where)
  } catch {
    throw new SettingsError('It could not be saved: Studio cannot write to its folder.', 503)
  }
}

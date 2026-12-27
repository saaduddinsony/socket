// Keys of other services that a person typed into the dashboard: Stripe, Vercel, Cloudflare.
//
// They belong to other companies' accounts, so they are kept in a file in Studio's own volume
// and never in a table: out of reach of SQL, of access tokens and of database backups. The
// price: after a restore on another server the keys have to be typed in again, and the pages
// say so.

import fs from 'node:fs'
import path from 'node:path'

import { SettingsError } from '../project-settings'

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

const FILE = '.socket-integrations.json'

export type StripeSecrets = {
  key: string
  /** Where Stripe sends changes, when it could be set up */
  webhook?: { id: string; url: string; secret: string }
  /** Why there is no webhook, in words for the page */
  webhookProblem?: string
}

export type VercelVariable = { id: string; key: string }

export type VercelSecrets = {
  token: string
  account: string
  teamId: string | null
  teamName: string | null
  link?: {
    projectId: string
    projectName: string
    targets: string[]
    publicPrefix: string
    /** What Socket wrote there, so that it can be taken away again */
    variables: VercelVariable[]
    /** Fingerprint of the values as they were sent */
    fingerprint: string
    sentAt: string
  }
}

export type CloudflareSecrets = {
  /** The zone (a 32-character hex id) whose cache this project's purge button clears */
  zone: string
  /** A Cloudflare API token with the "Cache Purge" permission on that zone */
  token: string
  savedAt: string
  /** When the cache was last cleared from here, for the page to show */
  purgedAt?: string
}

type ProjectSecrets = {
  stripe?: StripeSecrets
  vercel?: VercelSecrets
  cloudflare?: CloudflareSecrets
}
type Contents = Record<string, ProjectSecrets>

function secretsFile(): string | null {
  const folder = env.SOCKET_INTEGRATION_SECRETS_DIR || env.SNIPPETS_MANAGEMENT_FOLDER
  return folder ? path.join(folder, FILE) : null
}

function read(file: string): Contents {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    // Treating a damaged file as empty would drop every key at the next save
    throw error
  }
}

function write(file: string, contents: Contents) {
  const draft = `${file}.${process.pid}.tmp`
  fs.writeFileSync(draft, JSON.stringify(contents), { mode: 0o600 })
  fs.renameSync(draft, file)
}

/** What is saved for one project. Nothing saved, or no folder to save in: undefined. */
export function getIntegrationSecrets<K extends keyof ProjectSecrets>(
  ref: string,
  name: K
): ProjectSecrets[K] {
  const file = secretsFile()
  if (!file) return undefined
  const contents = read(file)
  return Object.hasOwn(contents, ref) ? contents[ref][name] : undefined
}

/** Saves or, with undefined, removes. One step after the other, so no change is lost. */
export function setIntegrationSecrets<K extends keyof ProjectSecrets>(
  ref: string,
  name: K,
  value: ProjectSecrets[K]
) {
  const file = secretsFile()
  if (!file) {
    throw new SettingsError(
      'This server has no folder to keep keys in. Update docker-compose.yml to the current release, which gives Studio one.',
      503
    )
  }
  const contents = read(file)
  const project: ProjectSecrets = Object.hasOwn(contents, ref) ? { ...contents[ref] } : {}
  if (value === undefined) delete project[name]
  else project[name] = value
  if (Object.keys(project).length > 0) contents[ref] = project
  else delete contents[ref]
  try {
    write(file, contents)
  } catch {
    throw new SettingsError('The key could not be saved: Studio cannot write to its folder.', 503)
  }
}

/** The projects that have something saved for this service. */
export function projectsWithSecrets(name: keyof ProjectSecrets): string[] {
  const file = secretsFile()
  if (!file) return []
  const contents = read(file)
  return Object.keys(contents).filter((ref) => contents[ref][name] !== undefined)
}

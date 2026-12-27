// The domains people gave their projects: `_socket_metadata.custom_domains`, one per project.

import crypto from 'node:crypto'

import { runWithDefaultStack } from '../project-stack'
import { executeQuery, type QueryOptions } from '../query'
import { databaseMark } from '../server-keys'

/**
 * dns          the name does not point at this server yet
 * proxy        something else answers on ports 80 and 443 and has to send the domain here
 * certificate  Socket answers for the name, and HTTPS does not work yet
 * ready        everything works, the project still shows its old address
 * active       the project's address, also in emails and sign-ins with other services
 */
export type DomainState = 'dns' | 'proxy' | 'certificate' | 'ready' | 'active'

export type DomainRow = {
  hostname: string
  project_ref: string
  /** The name leads to a proxy such as Cloudflare first, so its address is not this server's */
  proxied: boolean
  token: string
  state: DomainState
  /** What is in the way, for a person. Null when nothing is. */
  detail: string | null
  /** Once the name pointed here Socket keeps answering for it, whatever DNS says later */
  served_since: string | null
  checked_at: string | null
  created_at: string
}

/** A domain with what the gateway and the checks need to know about its project. */
export type DomainWithProject = DomainRow & {
  slug: string | null
  previous_slugs: string[] | null
  /** Sealed, see openAnonKey */
  anon_key: string | null
  stack_kind: string | null
  status: string
}

/** A problem with the request that its sender can solve. The message is shown as is. */
export class CustomDomainError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
    this.name = 'CustomDomainError'
  }
}

async function rawQuery<T>(options: QueryOptions): Promise<T[]> {
  // Socket's own tables are in the default database, whatever project a request is about
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>(options))
  if (error) throw error
  return data ?? []
}

const shared = globalThis as unknown as {
  __socketDomainTable?: { mark: string; done: Promise<void> }
}

function ensureTable(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketDomainTable?.mark === mark) return shared.__socketDomainTable.done
  const done = rawQuery({
    query: `
      CREATE SCHEMA IF NOT EXISTS _socket_metadata;
      CREATE TABLE IF NOT EXISTS _socket_metadata.custom_domains (
        hostname TEXT PRIMARY KEY,
        project_ref TEXT UNIQUE NOT NULL,
        proxied BOOLEAN NOT NULL DEFAULT FALSE,
        token TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'dns',
        detail TEXT,
        served_since TIMESTAMPTZ,
        checked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      GRANT ALL ON _socket_metadata.custom_domains TO postgres, service_role;
      REVOKE ALL ON _socket_metadata.custom_domains FROM anon, authenticated;
    `,
  }).then(
    () => undefined,
    (error) => {
      shared.__socketDomainTable = undefined
      throw error
    }
  )
  shared.__socketDomainTable = { mark, done }
  return done
}

async function domainQuery<T = unknown>(options: QueryOptions): Promise<T[]> {
  await ensureTable()
  return rawQuery<T>(options)
}

const COLUMNS = `d.hostname, d.project_ref, d.proxied, d.token, d.state, d.detail, d.served_since,
  d.checked_at, d.created_at`

/** The domains of all projects that still exist. */
export const listDomains = () =>
  domainQuery<DomainWithProject>({
    query: `
      SELECT ${COLUMNS}, p.slug, p.previous_slugs, p.anon_key, p.stack_kind, p.status
      FROM _socket_metadata.custom_domains d
      JOIN _socket_metadata.projects p ON p.ref = d.project_ref AND p.removed_at IS NULL
      ORDER BY d.hostname
    `,
  })

export async function getDomain(ref: string): Promise<DomainRow | null> {
  const rows = await domainQuery<DomainRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.custom_domains d WHERE d.project_ref = $1`,
    parameters: [ref],
  })
  return rows[0] ?? null
}

export async function insertDomain(ref: string, hostname: string, proxied: boolean) {
  const token = crypto.randomBytes(16).toString('hex')
  const rows = await domainQuery<{ hostname: string }>({
    query: `
      INSERT INTO _socket_metadata.custom_domains (hostname, project_ref, proxied, token)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT DO NOTHING
      RETURNING hostname
    `,
    parameters: [hostname, ref, proxied, token],
  })
  if (rows.length > 0) return
  const existing = await getDomain(ref)
  throw new CustomDomainError(
    existing
      ? `This project already has the domain ${existing.hostname}. Remove it first.`
      : `Another project of this server uses the domain ${hostname}.`,
    409
  )
}

export const setProxied = (ref: string, proxied: boolean) =>
  domainQuery({
    query: `UPDATE _socket_metadata.custom_domains SET proxied = $2 WHERE project_ref = $1`,
    parameters: [ref, proxied],
  })

/** Writes down what a check found. A domain in use stays in use. */
export const saveCheck = (
  hostname: string,
  { state, detail, served }: { state: DomainState; detail: string | null; served: boolean }
) =>
  domainQuery({
    query: `
      UPDATE _socket_metadata.custom_domains
      SET state = CASE WHEN state = 'active' THEN state ELSE $2 END, detail = $3,
          served_since = CASE WHEN $4 THEN coalesce(served_since, now()) ELSE served_since END,
          checked_at = now()
      WHERE hostname = $1
    `,
    parameters: [hostname, state, detail, served],
  })

export async function markActive(ref: string): Promise<boolean> {
  const rows = await domainQuery<{ hostname: string }>({
    query: `
      UPDATE _socket_metadata.custom_domains SET state = 'active'
      WHERE project_ref = $1 AND state IN ('ready', 'active') RETURNING hostname
    `,
    parameters: [ref],
  })
  return rows.length > 0
}

export async function removeDomainOf(ref: string): Promise<string | null> {
  const rows = await domainQuery<{ hostname: string }>({
    query: `DELETE FROM _socket_metadata.custom_domains WHERE project_ref = $1 RETURNING hostname`,
    parameters: [ref],
  })
  return rows[0]?.hostname ?? null
}

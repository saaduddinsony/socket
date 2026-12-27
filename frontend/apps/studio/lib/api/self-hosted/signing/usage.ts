// Who still uses the older of two signing keys. Advice for the moment before it ends: nothing
// here stops anyone.

import { getProjectSetting, setProjectSetting } from '../project-settings'
import { currentStack } from '../project-stack'
import { executeQuery } from '../query'
import type { SigningKey } from './state'

/** When something last came with the old anon key, the old service key, or a person's old token */
export type OldKeyUse = { anon: string | null; service: string | null; user: string | null }

const KINDS = ['anon', 'service', 'user'] as const

/**
 * The gateway notes this while it accepts two keys (the last plugin in volumes/api/kong.yml), in
 * its memory. So the times are read every minute and kept here.
 */
export async function noteOldKeyUse(): Promise<void> {
  const { ref, apiUrl } = currentStack()
  const response = await fetch(`${apiUrl}/socket/old-keys-seen`, {
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) return
  const seen = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!seen) return
  const saved = await readOldKeyUse()
  const next = { ...saved }
  for (const kind of KINDS) {
    const seconds = Number(seen[kind])
    if (!Number.isFinite(seconds) || seconds <= 0) continue
    const at = new Date(seconds * 1000).toISOString()
    if (!next[kind] || at > next[kind]!) next[kind] = at
  }
  if (KINDS.some((kind) => next[kind] !== saved[kind])) {
    await setProjectSetting(ref, 'signing_use', next)
  }
}

export async function readOldKeyUse(): Promise<OldKeyUse> {
  const saved = await getProjectSetting<Partial<OldKeyUse>>(currentStack().ref, 'signing_use')
  return { anon: saved?.anon ?? null, service: saved?.service ?? null, user: saved?.user ?? null }
}

/** The project's own SQL that holds one of these keys, by name. Nothing of it is changed. */
export async function sqlWithKey(key: SigningKey): Promise<string[]> {
  const { data: has } = await executeQuery<{ cron: boolean }>({
    query: `SELECT to_regclass('cron.job') IS NOT NULL AS cron`,
  })
  const { data, error } = await executeQuery<{ name: string }>({
    query: `
      WITH found AS (
        SELECT format('function %s.%s', n.nspname, p.proname) AS name,
               p.prosrc || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '') AS text
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', '_socket_auth')
        UNION ALL
        SELECT format('trigger %s on %s', t.tgname, t.tgrelid::regclass),
               pg_catalog.pg_get_triggerdef(t.oid)
        FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal
        ${
          has?.[0]?.cron
            ? `UNION ALL SELECT format('scheduled job %s', coalesce(jobname, jobid::text)), command FROM cron.job`
            : ''
        }
      )
      SELECT DISTINCT name FROM found
      WHERE strpos(text, $1) > 0 OR strpos(text, $2) > 0 OR strpos(text, $3) > 0
      ORDER BY name LIMIT 50
    `,
    parameters: [key.anonKey, key.serviceKey, key.secret],
  })
  if (error) throw error
  return (data ?? []).map((row) => row.name)
}

// Passwords and keys of destinations are kept sealed (see server-keys.ts), for one project and
// one destination only. So a row that was changed outside the dashboard has no password, and
// its pipeline stops: a project's rows never go to an address nobody chose for them.

import { openSecret, sealSecret } from '../project-settings'
import { jsonField } from '../server-keys'

export type Secrets = Record<string, string>

/** Where a pipeline reads and where it writes */
export type Route = { project_ref: string; kind: string; config: Record<string, unknown> }

const purpose = ({ project_ref, kind, config }: Route) =>
  `pipeline:${JSON.stringify([project_ref, kind, jsonField(config)])}`

export const sealSecrets = (secrets: Secrets, route: Route): string =>
  sealSecret(JSON.stringify(secrets), purpose(route))

/** null when this install cannot read them, or they were kept for another route */
export function openSecrets(row: Route & { secrets: string }): Secrets | null {
  try {
    const text = openSecret(row.secrets, purpose(row))
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

// The key for the answers to workflow approvals. The dashboard server and the AI service share it.
// It is in no database, so neither SQL nor a backup has it: keys-init in docker-compose.yml makes
// it once in a volume of its own. A key in .env comes first. A project with an AI service of its
// own gets it from here (metadata.ts).

import { readFileSync } from 'node:fs'

export function approvalKey(): string | null {
  const given = process.env.APPROVAL_SIGNING_KEY
  if (given) return given
  const file = process.env.APPROVAL_SIGNING_KEY_FILE
  if (!file) return null
  try {
    return readFileSync(file, 'utf8').trim() || null
  } catch {
    return null
  }
}

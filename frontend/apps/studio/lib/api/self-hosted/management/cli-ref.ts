// The Supabase CLI only takes a project ID of exactly twenty lowercase letters. Socket's
// project IDs are free text ("default", "shop-eu"), so every project also answers to a
// twenty-letter form of its ID. The management API shows that form and accepts both.

import crypto from 'node:crypto'

const CLI_REF = /^[a-z]{20}$/

export const isCliRef = (value: string) => CLI_REF.test(value)

/** The twenty-letter form of a project ID. The same ID always gives the same letters. */
export function cliRefOf(ref: string): string {
  if (isCliRef(ref)) return ref
  const digest = crypto.createHash('sha256').update(`socket-project:${ref}`).digest()
  let letters = ''
  // A byte is used only when it falls on a whole number of alphabets, so each letter is
  // equally likely. 32 bytes give 20 letters with room to spare.
  for (const byte of digest) {
    if (byte < 234) letters += String.fromCharCode(97 + (byte % 26))
    if (letters.length === 20) return letters
  }
  // Fewer than 20 usable bytes: about once in 10^15 IDs. Stretch the digest and go on.
  return (letters + cliRefOf(`${ref}:${digest.toString('hex')}`)).slice(0, 20)
}

/** Finds the project a caller means: by its ID, an ID it has or had in the dashboard, or the twenty-letter form. */
export function findByAnyRef<
  T extends { ref: string; slug?: string | null; previous_slugs?: string[] | null },
>(projects: T[], ref: string): T | undefined {
  return (
    projects.find((project) => project.ref === ref) ??
    projects.find((project) => project.slug === ref) ??
    projects.find((project) => (project.previous_slugs ?? []).includes(ref)) ??
    (isCliRef(ref) ? projects.find((project) => cliRefOf(project.ref) === ref) : undefined)
  )
}

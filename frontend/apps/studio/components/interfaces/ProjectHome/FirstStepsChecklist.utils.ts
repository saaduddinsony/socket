/** What the database says about a new project, in one round trip. */
export interface FirstStepsCounts {
  tables: number
  protected_tables: number
  policies: number
  users: number
}

export type FirstStepKey = 'table' | 'access' | 'keys' | 'user'

export interface FirstStep {
  key: FirstStepKey
  title: string
  description: string
  href: string
  done: boolean
}

// Counts only what the checklist needs. Reading auth.users is capped at one
// row, so a project with millions of users pays nothing for this.
export const FIRST_STEPS_SQL = /* SQL */ `
select
  (select count(*) from pg_catalog.pg_tables where schemaname = 'public')::int as tables,
  (
    select count(*)
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
  )::int as protected_tables,
  (select count(*) from pg_catalog.pg_policies where schemaname = 'public')::int as policies,
  (select count(*) from (select 1 from auth.users limit 1) first_user)::int as users
`.trim()

/**
 * The four things a project needs before an app can use it, in the order they
 * depend on each other. Three are read from the database; copying the keys
 * leaves no trace there, so that one is ticked when its page has been opened
 * from here.
 */
export function buildFirstSteps(
  ref: string,
  counts: FirstStepsCounts,
  keysOpened: boolean
): FirstStep[] {
  const base = `/project/${ref}`
  return [
    {
      key: 'table',
      title: 'Create your first table',
      description: 'Tables hold your data and get an API as soon as they exist.',
      href: `${base}/editor`,
      done: counts.tables > 0,
    },
    {
      key: 'access',
      title: 'Decide who can read it',
      description:
        'Turn on row level security and add a policy, so the public key only reaches the rows you allow.',
      href: `${base}/auth/policies`,
      done: counts.protected_tables > 0 && counts.policies > 0,
    },
    {
      key: 'keys',
      title: 'Copy the URL and keys into your app',
      description: 'Your app needs the project URL and the public key to connect.',
      href: `${base}/settings/api-keys/new`,
      done: keysOpened,
    },
    {
      key: 'user',
      title: 'Sign in a first user',
      description: 'Sign up from your app, or add a user here to try your access rules.',
      href: `${base}/auth/users`,
      done: counts.users > 0,
    },
  ]
}

export const countDone = (steps: FirstStep[]) => steps.filter((step) => step.done).length

// The major versions of Postgres that Socket runs. The images behind them are named in
// provisioner/postgres.mjs, which postgres-versions.test.ts compares this with.

export const POSTGRES_MAJORS = [15, 17]
/** What a new project gets, and what an older one can move to. */
export const NEWEST_POSTGRES = 17

/** The version a request asks for, or undefined when it asks for none that Socket has. */
export function postgresMajorFrom(value: unknown): number | undefined {
  const major = Number(value)
  return POSTGRES_MAJORS.includes(major) ? major : undefined
}

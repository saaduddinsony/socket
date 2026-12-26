// Where the install under test is, and the two keys every Socket install has.

function need(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(
      `${name} is not set. The suite needs SOCKET_URL, SOCKET_ANON_KEY and SOCKET_SERVICE_KEY.`
    )
  }
  return value
}

export const url = need('SOCKET_URL').replace(/\/+$/, '')
export const anonKey = need('SOCKET_ANON_KEY')
export const serviceKey = need('SOCKET_SERVICE_KEY')

/** Only for installs older than the admin API: a Postgres address to load the test project through. */
export const databaseUrl = process.env.SOCKET_DB_URL || ''

/** A label for the report, when the install does not name its own edition. */
export const editionLabel = process.env.SOCKET_EDITION || ''

import { dashboardSessionExpiry } from './dashboard-auth'
import { markSignedOut, mergeSignedOut, sessionFingerprint } from './login-guard'
import { ensureMetadataSchema } from './metadata'
import { executeQuery } from './query'

/**
 * Ends a dashboard session on the server. It is remembered at once in memory, and written to the
 * database so that it stays ended after Studio restarts. Only a fingerprint of the session is
 * kept, and only until the session would have run out anyway.
 */
export async function signOutDashboardSession(session: string | null | undefined): Promise<void> {
  const expiresAtMs = dashboardSessionExpiry(session)
  if (!session || expiresAtMs === null || expiresAtMs <= Date.now()) return

  const fingerprint = sessionFingerprint(session)
  markSignedOut(fingerprint, expiresAtMs)

  try {
    await ensureMetadataSchema()
    const { error } = await executeQuery({
      query: `
        INSERT INTO _socket_metadata.dashboard_signed_out (fingerprint, expires_at)
        VALUES ($1, to_timestamp($2::double precision / 1000))
        ON CONFLICT (fingerprint) DO NOTHING
      `,
      parameters: [fingerprint, expiresAtMs],
    })
    if (error) throw new Error(error.message)
  } catch (error) {
    console.error(
      'Could not store the signed-out session, it is remembered until a restart:',
      error
    )
  }
}

/** Reads the signed-out sessions back, and forgets the ones that have run out. */
export async function loadSignedOutSessions(): Promise<void> {
  await ensureMetadataSchema()
  await executeQuery({
    query: `DELETE FROM _socket_metadata.dashboard_signed_out WHERE expires_at <= NOW()`,
  })
  const { data, error } = await executeQuery<{
    fingerprint: string
    expires_at_ms: string
  }>({
    query: `
      SELECT fingerprint, (extract(epoch from expires_at) * 1000)::bigint::text AS expires_at_ms
      FROM _socket_metadata.dashboard_signed_out
    `,
  })
  if (error) throw new Error(error.message)
  mergeSignedOut(
    (data ?? []).map((row) => ({
      fingerprint: row.fingerprint,
      expiresAtMs: Number(row.expires_at_ms),
    }))
  )
}

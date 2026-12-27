/**
 * Every address the dashboard sends people to for documentation lives in this file, so
 * that Socket's own docs site can replace them in one place when it exists.
 *
 * Until then there are two destinations:
 *
 * - Socket's own features (install, updates, backups, projects, the AI pages) are
 *   described in the repository.
 * - The database, Auth, Storage, Realtime, the Data API and the client libraries are the
 *   same open-source software that Supabase documents, and an app talks to Socket with
 *   Supabase's client libraries. Guide links built as `${DOCS_URL}/guides/...` use
 *   Supabase's paths, so they open Supabase's guide for that subject. `UpstreamDocsHint`
 *   says so on each such link.
 *
 * One file cannot import from here: hooks/custom-content/custom-content.json holds the
 * client library links of the Connect panel, which lead to Supabase's reference pages.
 */
export const SOCKET_REPO_URL = 'https://github.com/saaduddinsony/socket'

/** Socket's own documentation: the README of the repository. */
export const SOCKET_DOCS_URL = `${SOCKET_REPO_URL}#readme`

/**
 * Where "Feedback" in the header sends people on a self-hosted server. It stays empty, and
 * the Feedback button stays hidden, until Issues is switched on for the repository. Then:
 * `${SOCKET_REPO_URL}/issues/new/choose`
 */
export const SOCKET_NEW_ISSUE_URL: string | null = null

/** Supabase's documentation, for the parts Socket shares with it. No trailing slash. */
export const UPSTREAM_DOCS_URL = 'https://supabase.com/docs'

/** Shown as the tooltip of a link that opens Supabase's documentation. */
export const UPSTREAM_DOCS_HINT =
  "Opens Supabase's guide. Socket runs the same open-source software for this feature."

/**
 * Base of the guide links (`${DOCS_URL}/guides/...`). Set NEXT_PUBLIC_DOCS_URL at build
 * time to a site that serves the same paths to send them elsewhere.
 */
export const DOCS_URL = (process.env.NEXT_PUBLIC_DOCS_URL || UPSTREAM_DOCS_URL).replace(/\/+$/, '')

export function isUpstreamDocsUrl(href: string | null | undefined): boolean {
  return !!href && (href === UPSTREAM_DOCS_URL || href.startsWith(`${UPSTREAM_DOCS_URL}/`))
}

/** The page a plain "Docs" button opens: Socket's own documentation. */
export function getDocsLandingUrl(): string {
  return SOCKET_DOCS_URL
}

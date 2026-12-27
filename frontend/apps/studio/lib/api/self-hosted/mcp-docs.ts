const DOCS_API_URL = 'https://supabase.com/docs/api/graphql'
const DOCS_CHECK_EVERY_MS = 10 * 60 * 1000
let docsCheck: { at: number; reachable: Promise<boolean> } | undefined

// The docs tool searches the Supabase documentation on supabase.com, and the MCP library
// asks that site before it answers anything. A server with no way out must still get its
// database tools, so the docs tool is only offered by default while the site answers.
export function docsReachable(): Promise<boolean> {
  if (!docsCheck || Date.now() - docsCheck.at > DOCS_CHECK_EVERY_MS) {
    docsCheck = {
      at: Date.now(),
      reachable: fetch(DOCS_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ __typename }' }),
        signal: AbortSignal.timeout(3000),
      }).then(
        (response) => response.ok,
        () => false
      ),
    }
  }
  return docsCheck.reachable
}

export function forgetDocsCheck() {
  docsCheck = undefined
}

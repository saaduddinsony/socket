import path from 'path'

import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { IS_PLATFORM } from '@/lib/constants'
import { stackEnv } from '@/lib/api/self-hosted/project-stack'

// Self-host-only server-side proxy for the AI data path (Agents / Sources /
// KnowledgeBases / Workflows / Orchestrations / Copilot / ... — everything
// lib/ai-api.ts addresses at /platform/project-api/{ref}/{endpoint}).
//
// Mirrors the verified self-host pattern (lib/api/self-hosted/query.ts,
// settings.ts): a same-origin Studio-server route holds the privileged
// `service_role` credential and talks straight to the local backend — no
// per-user browser token, no control plane. `[ref]` is accepted only for
// URL-shape parity with the platform base URL (getProjectApiBaseUrl). It decides
// which project's AI service and key are used: apiWrapper picks the stack of that
// project, and stackEnv() below reads that stack's gateway address and service key.
//
// Target + header shape mirror the control plane's own project-api proxy
// (`proxy_project_api`): both route through Kong at `/api/<subpath>`
// and send BOTH headers:
//  - `apikey`: every project-api-* route in volumes/api/kong.yml
//    carries Kong's key-auth plugin, which (with no `key_in_header`
//    override) reads the key from `apikey`, NOT from Authorization — omitting
//    this header makes Kong itself 401 the request before it ever reaches
//    project-service.
//  - `Authorization: Bearer <service_role>`: the project-service's own JWT
//    check accepts the raw SERVICE_ROLE_KEY string as a service-role bearer
//    token.
//
// SECURITY INVARIANT: service_role never reaches the browser. It is read
// from `stackEnv().SUPABASE_SERVICE_KEY` here, server-side only, and this
// handler OVERRIDES (never forwards) whatever Authorization header the
// browser sent — an inbound Authorization header is never trusted or
// relayed upstream.

export const config = {
  api: {
    // Forward the request body byte-for-byte (JSON, multipart file uploads)
    // rather than relying on Next's built-in JSON-only parser, which would
    // silently drop multipart bodies (sourcesApi.upload).
    bodyParser: false,
  },
}

async function readRawBody(req: NextApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

// Bodies are only read for methods the control-plane proxy itself reads a
// body for (`proxy_project_api`: `request.method in ["POST",
// "PUT", "PATCH"]`) — matches every ai-api.ts call shape (DELETE/GET never
// send a body) and avoids attempting to read a body that will never arrive.
const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH'])

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Prod never uses this route — the control plane owns /platform/project-api
  // routing there. Hard no-op so this file can never become a prod code path.
  if (IS_PLATFORM) {
    res.status(404).json({ error: { message: 'Not found' } })
    return
  }

  const serviceKey = stackEnv().SUPABASE_SERVICE_KEY
  const supabaseUrl = stackEnv().SUPABASE_URL
  if (!serviceKey || !supabaseUrl) {
    res.status(500).json({
      error: {
        message:
          'Self-host project-api proxy is not configured (SUPABASE_SERVICE_KEY / SUPABASE_URL)',
      },
    })
    return
  }

  const pathParam = req.query.path
  const segments = Array.isArray(pathParam) ? pathParam : pathParam ? [pathParam] : []
  // Reject `.`/`..` segments outright, and reject any segment that smuggles
  // a traversal via an embedded slash — Next's catch-all splits on literal
  // '/' in the URL *before* decoding each segment, so a percent-encoded
  // slash (e.g. `a%2f..%2f..%2fb`) survives as a single segment that decodes
  // to `a/../../b` rather than three separate segments. Normalizing against
  // a sentinel base (not bare `/`, which would just silently clamp excess
  // `..` at the filesystem root instead of surfacing the escape) and
  // checking the result still starts with that base catches both forms.
  const joined = segments.join('/')
  const normalized = path.posix.normalize(`/__base__/${joined}`)
  const escapesBase =
    segments.some((s) => s === '.' || s === '..') ||
    (normalized !== '/__base__' && !normalized.startsWith('/__base__/'))
  if (escapesBase) {
    res.status(400).json({ error: { message: 'Invalid path' } })
    return
  }
  const subpath = joined
  // Workflow-approval decisions must only go through the identity routes (workflow-approvals/
  // decide|cancel), which mint a signed decider statement. Reject them here so this generic
  // service_role proxy can never forward a forged decide/cancel to the AI service.
  if (
    /^workflows\/[^/]+\/executions\/[^/]+\/approvals\/[^/]+\/decide\/?$/.test(subpath) ||
    /^workflows\/[^/]+\/executions\/[^/]+\/cancel\/?$/.test(subpath)
  ) {
    res.status(403).json({ error: { message: 'Use the approvals route to answer an approval' } })
    return
  }
  const search = new URL(req.url ?? '', 'http://internal').search
  const targetUrl = `${supabaseUrl}/api/${subpath}${search}`
  // Defence in depth: posix.normalize above does NOT treat '\' as a separator,
  // but the WHATWG URL parser that fetch() uses DOES fold '\' into '/' for http
  // URLs — so a segment like `..\auth/v1/admin/users` passes the posix guard yet
  // resolves, at fetch time, to `/auth/...`, escaping `/api/` and aiming the
  // server-injected service_role at any Kong service. Validate the ACTUAL path
  // fetch will use: re-parse targetUrl and require its pathname to stay under
  // `/api/`. This catches backslashes, encoded backslashes, and any other parser
  // quirk regardless of how the segment was smuggled in.
  // For a project with a stack of its own the AI routes are under /projects/<ref>/api/,
  // and the path has to stay under that project's routes, not merely under some /api/.
  const apiRoot = new URL(`${supabaseUrl}/api/`).pathname
  if (!new URL(targetUrl).pathname.startsWith(apiRoot)) {
    res.status(400).json({ error: { message: 'Invalid path' } })
    return
  }

  const method = req.method ?? 'GET'
  const headers: Record<string, string> = {
    apikey: serviceKey,
    // OVERRIDE — never trust/forward the browser's inbound Authorization.
    Authorization: `Bearer ${serviceKey}`,
    Accept: 'application/json',
  }
  const contentType = req.headers['content-type']
  if (contentType) headers['Content-Type'] = contentType

  let body = METHODS_WITH_BODY.has(method) ? await readRawBody(req) : undefined

  // Starting a workflow: stamp WHO started it with a signed statement, taken from the signed-in
  // member (never from the browser body). The AI service trusts the run initiator only from this
  // statement, so it can enforce "the person who started a run can't approve it". A member-started
  // run MUST carry a real initiator, because an unknown starter is the LOOSER case (the AI service
  // can only refuse a self-approval when it knows who started the run). So if the member can't be
  // named, or the statement can't be signed, the execute is refused here rather than started
  // without a known starter. The decision is by PATH alone, whatever the content type (Flask reads
  // JSON from several), so it can't be slipped past with an odd Content-Type, a trailing/double
  // slash or an encoded path: the normalized path is matched.
  const normalizedSubpath = normalized.startsWith('/__base__/')
    ? normalized.slice('/__base__/'.length)
    : normalized === '/__base__'
      ? ''
      : normalized.replace(/^\/+/, '')
  const execMatch =
    method === 'POST'
      ? normalizedSubpath.match(/^workflows\/([^/]+)\/execute(?:\/stream)?$/)
      : null
  if (execMatch) {
    const { deciderFromRequest, mintAssertion } = await import(
      '@/lib/api/self-hosted/workflow-approvals'
    )
    const ref = Array.isArray(req.query.ref) ? req.query.ref[0] : req.query.ref
    const who = await deciderFromRequest(req, String(ref))
    if (!who.ok) {
      res.status(who.status).json({ error: { message: who.message } })
      return
    }
    const assertion = await mintAssertion({
      act: 'initiate',
      workflow_id: execMatch[1],
      user_id: who.decider.user_id,
      roles: who.decider.roles,
    })
    if (!assertion) {
      res
        .status(503)
        .json({ error: { message: 'Approval signing key is unavailable; cannot start a run.' } })
      return
    }
    let parsed: Record<string, unknown> = {}
    if (body && body.length) {
      try {
        parsed = JSON.parse(body.toString('utf8'))
      } catch {
        res.status(400).json({ error: { message: 'Invalid JSON body' } })
        return
      }
    }
    parsed.initiator_assertion = assertion
    body = Buffer.from(JSON.stringify(parsed))
    headers['Content-Type'] = 'application/json'
  }

  let upstream: Response
  try {
    // Node's Buffer is a Uint8Array at runtime (a valid BodyInit for
    // fetch/undici) but its type doesn't structurally satisfy the DOM
    // BodyInit union — cast, not a behavior change.
    upstream = await fetch(targetUrl, { method, headers, body: body as BodyInit | undefined })
  } catch (err) {
    res.status(503).json({
      error: {
        message: `project-api unreachable: ${err instanceof Error ? err.message : String(err)}`,
      },
    })
    return
  }

  res.status(upstream.status)
  const upstreamContentType = upstream.headers.get('content-type')
  if (upstreamContentType) res.setHeader('Content-Type', upstreamContentType)
  const contentRange = upstream.headers.get('content-range')
  if (contentRange) res.setHeader('Content-Range', contentRange)

  // Stream SSE (agent-run / copilot-chat) chunk-by-chunk instead of
  // buffering — mirrors the control plane's own `generate()` passthrough.
  if (upstreamContentType?.includes('text/event-stream') && upstream.body) {
    // Next.js compresses answers, and a compressed stream reaches a browser only when it
    // is full or over. A run that waits for an approval would then never show its question.
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('X-Accel-Buffering', 'no')
    const reader = upstream.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
    } finally {
      res.end()
    }
    return
  }

  const buf = Buffer.from(await upstream.arrayBuffer())
  res.end(buf)
}

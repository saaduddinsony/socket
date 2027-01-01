// A tiny OpenID Connect provider, only for the stack test. No dependencies: Node's own crypto
// signs the ID token (RS256) and serves the JWKS. It is NOT a real provider — it has a control
// endpoint that decides who the next sign-in returns — so it never runs outside the test.
//
// Env:
//   OIDC_ISSUER        the issuer URL, e.g. https://oidc.test  (must match how the dashboard reaches it)
//   OIDC_CLIENT_ID     the client id the dashboard is configured with
//   OIDC_CLIENT_SECRET the client secret (checked on the token request)
//   OIDC_TLS_CERT      path to the server certificate (PEM)
//   OIDC_TLS_KEY       path to its private key (PEM)
// It listens on :443 so the dashboard's https-only, standard-port guard accepts it.

import { createHmac, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'

const ISSUER = (process.env.OIDC_ISSUER || 'https://oidc.test').replace(/\/+$/, '')
const CLIENT_ID = process.env.OIDC_CLIENT_ID || 'socket-dashboard'
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET || 'a-test-client-secret'
const KID = 'test-key-1'

// One signing key for the life of the fixture.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = publicKey.export({ format: 'jwk' }) // { kty, n, e }

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const jsonSeg = (obj) => b64url(JSON.stringify(obj))

function signIdToken(claims) {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID }
  const signingInput = `${jsonSeg(header)}.${jsonSeg(claims)}`
  const sig = createSign('RSA-SHA256').update(signingInput).end().sign(privateKey)
  return `${signingInput}.${b64url(sig)}`
}

// The user the next /authorize will issue a code for. The test sets it through /_set.
let nextUser = { sub: 'user-1', email: 'alice@example.com', emailVerified: true }
// code -> { nonce, user }, consumed once at /token
const codes = new Map()

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(data)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const server = createServer(
  { cert: readFileSync(process.env.OIDC_TLS_CERT), key: readFileSync(process.env.OIDC_TLS_KEY) },
  async (req, res) => {
    const url = new URL(req.url, ISSUER)
    const path = url.pathname

    if (req.method === 'GET' && path === '/.well-known/openid-configuration') {
      return send(res, 200, {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
      })
    }

    if (req.method === 'GET' && path === '/jwks') {
      return send(res, 200, {
        keys: [{ kty: jwk.kty, use: 'sig', alg: 'RS256', kid: KID, n: jwk.n, e: jwk.e }],
      })
    }

    // The dashboard sends the browser here. We skip any login UI: a code is minted for whoever
    // /_set last named, carrying the dashboard's nonce, and the browser is sent back.
    if (req.method === 'GET' && path === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri')
      const state = url.searchParams.get('state') || ''
      const nonce = url.searchParams.get('nonce') || ''
      if (!redirectUri) return send(res, 400, { error: 'invalid_request' })
      const code = b64url(randomBytes(18))
      codes.set(code, { nonce, user: { ...nextUser } })
      const back = new URL(redirectUri)
      back.searchParams.set('code', code)
      if (state) back.searchParams.set('state', state)
      return send(res, 302, '', { location: back.toString() })
    }

    if (req.method === 'POST' && path === '/token') {
      const auth = req.headers.authorization || ''
      const expected = 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')
      // A constant-time-ish check; a real provider would do more.
      const ok = auth.length === expected.length &&
        createHmac('sha256', 'x').update(auth).digest('hex') ===
          createHmac('sha256', 'x').update(expected).digest('hex')
      if (!ok) return send(res, 401, { error: 'invalid_client' })
      const form = new URLSearchParams(await readBody(req))
      const entry = codes.get(form.get('code') || '')
      codes.delete(form.get('code') || '')
      if (!entry) return send(res, 400, { error: 'invalid_grant' })
      const now = Math.floor(Date.now() / 1000)
      const idToken = signIdToken({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: entry.user.sub,
        email: entry.user.email,
        email_verified: entry.user.emailVerified,
        nonce: entry.nonce,
        iat: now,
        exp: now + 300,
      })
      return send(res, 200, { access_token: b64url(randomBytes(18)), token_type: 'Bearer', id_token: idToken })
    }

    // Test control: who the next sign-in returns. Not part of OIDC.
    if (req.method === 'POST' && path === '/_set') {
      const body = JSON.parse((await readBody(req)) || '{}')
      nextUser = {
        sub: body.sub || 'user-1',
        email: String(body.email || ''),
        emailVerified: body.emailVerified !== false,
      }
      return send(res, 200, { ok: true, nextUser })
    }

    return send(res, 404, { error: 'not_found' })
  }
)

server.listen(443, () => console.log(`oidc provider on ${ISSUER}`))

// Sign-in through the identity provider of a company, and every way to lie in its name that I know of
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { constants, createCipheriv, createHash, createSign, createVerify, publicEncrypt, randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { claimsOf, start } from './harness.mjs'

let socket, folder, okta, other, web, metadataOf
const app = 'https://app.example.com/in'
const settings = async (body) => {
  const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
  assert.equal(status, 200, text)
}
const admin = (method, path = '', body) => socket.send(method, `/auth/v1/admin/sso/providers${path}`, { headers: socket.service, body })
const ok = ({ status, json, text }, wanted = 200) => {
  assert.equal(status, wanted, text)
  return json
}
const fails = ({ status, json, text }, wanted, code) => assert.deepEqual([status, json?.error_code], [wanted, code], text)
const at = (seconds) => new Date(Date.now() + seconds * 1000).toISOString().slice(0, 19) + 'Z'
const base = () => `${socket.url}/auth/v1/sso/saml`

/** An identity provider: a name, a key and a certificate */
const identity = (name, bits = 2048) => {
  const [key, cert] = [join(folder, `${bits}${createHash('md5').update(name).digest('hex')}.key`), join(folder, `${bits}${createHash('md5').update(name).digest('hex')}.crt`)]
  execFileSync('openssl', ['req', '-x509', '-newkey', `rsa:${bits}`, '-nodes', '-keyout', key, '-out', cert, '-days', '30', '-subj', '/CN=idp'], { stdio: 'ignore' })
  return { name, key: readFileSync(key, 'utf8'), certificate: readFileSync(cert, 'utf8').replace(/-----[A-Z ]+-----|\s/g, '') }
}
const metadata = ({ name, certificate }, { extra = '', location = 'https://idp.example.com/sso?app=1&x=2', use = ' use="signing"' } = {}) =>
  `<?xml version="1.0" encoding="UTF-8"?>${extra}<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${name}"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`
  + `<md:KeyDescriptor${use}><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
  + `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example.com/post"/><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${location.replaceAll('&', '&amp;')}"/></md:IDPSSODescriptor></md:EntityDescriptor>`

/** Signs an element that is written in its canonical form, and puts the signature right behind its issuer */
const signed = (xml, { key }, { hash = 'sha256', method = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', digest = 'http://www.w3.org/2001/04/xmlenc#sha256', to, more = '' } = {}) => {
  const id = to ?? xml.match(/ ID="([^"]+)"/)[1]
  const info = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod><ds:SignatureMethod Algorithm="${method}"></ds:SignatureMethod><ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>${more}</ds:Transforms><ds:DigestMethod Algorithm="${digest}"></ds:DigestMethod><ds:DigestValue>${createHash(hash).update(xml).digest('base64')}</ds:DigestValue></ds:Reference></ds:SignedInfo>`
  const signature = `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${info.replace(' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"', '')}<ds:SignatureValue>${createSign(hash === 'sha1' ? 'RSA-SHA1' : 'RSA-SHA256').update(info).sign(key, 'base64')}</ds:SignatureValue></ds:Signature>`
  const end = xml.indexOf('</saml:Issuer>') + '</saml:Issuer>'.length
  return xml.slice(0, end) + signature + xml.slice(end)
}
const A = ' xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"'
const assertion = (who, { asked, id = '_a' + randomBytes(8).toString('hex'), name = 'ann-1', format = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', attributes = { email: 'ann@corp.example' }, until = 300, from = -10, issuer = who.name, recipient = `${base()}/acs`, audience = `${base()}/metadata`, session = '', confirmed = true } = {}) =>
  `<saml:Assertion${A} ID="${id}" IssueInstant="${at(0)}" Version="2.0"><saml:Issuer>${issuer}</saml:Issuer><saml:Subject><saml:NameID Format="${format}">${name}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`
  + `<saml:SubjectConfirmationData${asked ? ` InResponseTo="${asked}"` : ''}${confirmed ? ` NotOnOrAfter="${at(until)}"` : ''} Recipient="${recipient}"></saml:SubjectConfirmationData></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(from)}" NotOnOrAfter="${at(until)}">`
  + `${audience === null ? '' : `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>`}</saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}"${session}><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
  + `<saml:AttributeStatement>${Object.entries(attributes).map(([key, value]) => `<saml:Attribute Name="${key}">${[value].flat().map((one) => `<saml:AttributeValue>${one}</saml:AttributeValue>`).join('')}</saml:Attribute>`).join('')}</saml:AttributeStatement></saml:Assertion>`
const response = (who, inner, { asked, id = '_r' + randomBytes(8).toString('hex'), status = 'Success', to = `${base()}/acs`, issuer = who.name } = {}) =>
  `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${to}" ID="${id}"${asked ? ` InResponseTo="${asked}"` : ''} IssueInstant="${at(0)}" Version="2.0"><saml:Issuer${A}>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${status}"></samlp:StatusCode></samlp:Status>${inner}</samlp:Response>`

/** Begins at the app: what the browser takes to the identity provider */
const begin = async (body = { domain: 'corp.example' }) => {
  const { url } = ok(await socket.send('POST', '/auth/v1/sso', { headers: socket.anon, body: { redirect_to: app, skip_http_redirect: true, ...body } }))
  const query = new URL(url).searchParams
  const xml = inflateRawSync(Buffer.from(query.get('SAMLRequest'), 'base64')).toString()
  return { url, query, xml, asked: xml.match(/ ID="([^"]+)"/)[1], state: query.get('RelayState') }
}
/** Ends there: what the browser brings back, and where it is sent */
const back = async (xml, state = '') => {
  const answer = await socket.send('POST', '/auth/v1/sso/saml/acs', { raw: true, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64'), RelayState: state }).toString() })
  assert.equal(answer.status, 303, answer.text)
  const to = new URL(answer.headers.get('location'))
  return { to, ...Object.fromEntries(new URLSearchParams(to.hash.slice(1))), code: to.searchParams.get('code') }
}
const me = (session) => socket.send('GET', '/auth/v1/user', { headers: { ...socket.anon, authorization: `Bearer ${session.access_token}` } })
/** A whole sign-in that is right, but for what the test changes */
const come = async (change = {}, who = okta, wrap = (inner, asked) => response(who, inner, { asked })) => {
  const { asked, state } = await begin()
  return back(wrap(signed(assertion(who, { asked, ...change }), who), asked), state)
}
const reasons = async () => (await (await socket.signIn()).as('GET', '/api/platform/projects/default/logs')).text

before(async () => {
  folder = mkdtempSync(join(tmpdir(), 'socket-idp-'))
  okta = identity('https://idp.example.com/okta')
  other = identity('https://idp.example.com/other')
  metadataOf = () => metadata(okta)
  web = createServer((request, response) => response.end(metadataOf()))
  await new Promise((done) => web.listen(0, '127.0.0.1', done))
  socket = await start({ inside: `localhost 127.0.0.1:${web.address().port}` })
  await settings({ DISABLE_SIGNUP: false, SITE_URL: 'https://app.example.com' })
})
after(() => {
  web.close()
  socket.stop()
  rmSync(folder, { recursive: true, force: true })
})

describe('setting it up', () => {
  test('nothing answers while it is off', async () => {
    fails(await socket.send('GET', '/auth/v1/sso/saml/metadata'), 404, 'saml_provider_disabled')
    fails(await socket.send('POST', '/auth/v1/sso', { headers: socket.anon, body: { domain: 'corp.example' } }), 404, 'saml_provider_disabled')
    assert.equal((await socket.send('POST', '/auth/v1/sso/saml/acs', { body: {} })).status, 404)
    assert.equal((await admin('POST', '', { type: 'saml', metadata_xml: metadata(okta) })).status, 404)
  })
  test('the key is made once, is shown to nobody, and stays', async () => {
    await settings({ SAML_ENABLED: true })
    const read = async () => (await socket.send('GET', '/auth/v1/sso/saml/metadata')).text
    const first = await read()
    assert.match(first, new RegExp(`entityID="${base()}/metadata"`))
    assert.match(first, new RegExp(`Location="${base()}/acs"`))
    assert.doesNotMatch(first, /use="encryption"/)
    await settings({ SAML_ENABLED: false })
    await settings({ SAML_ENABLED: true, SAML_PRIVATE_KEY: 'mine' })
    assert.equal(await read(), first)
    const shown = (await (await socket.signIn()).as('GET', '/api/platform/auth/default/config')).text
    assert.doesNotMatch(shown, /SAML_PRIVATE_KEY|SAML_CERTIFICATE|BEGIN/)
    assert.equal(ok(await socket.send('GET', '/auth/v1/settings', { headers: socket.anon })).saml_enabled, true)
  })
  test('only the service key and the dashboard manage companies', async () => {
    for (const headers of [socket.anon, {}]) assert.ok([401, 403].includes((await socket.send('GET', '/auth/v1/admin/sso/providers', { headers })).status))
    const xml = metadata(okta)
    for (const [body, code] of [[{ metadata_xml: xml }, 'validation_failed'], [{ type: 'saml' }, 'validation_failed'], [{ type: 'saml', metadata_xml: xml, metadata_url: 'https://x.example' }, 'validation_failed'],
      [{ type: 'saml', metadata_url: 'http://x.example/m' }, 'validation_failed'], [{ type: 'saml', metadata_url: 'https://127.0.0.1/m' }, 'saml_metadata_fetch_failed'], [{ type: 'saml', metadata_xml: xml, domains: ['not a domain'] }, 'validation_failed'],
      [{ type: 'saml', metadata_xml: '<a/>' }, 'saml_metadata_fetch_failed'], [{ type: 'saml', metadata_xml: 'nonsense' }, 'saml_metadata_fetch_failed'], [{ type: 'saml', metadata_xml: metadata(okta, { extra: '<!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]>' }) }, 'saml_metadata_fetch_failed'],
      [{ type: 'saml', metadata_xml: metadata(okta, { use: ' use="encryption"' }) }, 'saml_metadata_fetch_failed'], [{ type: 'saml', metadata_xml: metadata(okta, { location: 'javascript:alert(1)' }) }, 'saml_metadata_fetch_failed'],
      [{ type: 'saml', metadata_xml: metadata(identity('https://idp.example.com/weak', 1024)) }, 'saml_metadata_fetch_failed'], [{ type: 'saml', metadata_xml: xml, attribute_mapping: { keys: 'x' } }, 'validation_failed']]) fails(await admin('POST', '', body), 400, code)
    const made = ok(await admin('POST', '', { type: 'saml', metadata_xml: xml, domains: ['Corp.Example', 'corp.example', 'sub.corp.example'] }), 201)
    assert.deepEqual([made.saml.entity_id, made.domains.map((d) => d.domain)], [okta.name, ['corp.example', 'sub.corp.example']])
    fails(await admin('POST', '', { type: 'saml', metadata_xml: xml }), 422, 'saml_idp_already_exists')
    fails(await admin('POST', '', { type: 'saml', metadata_xml: metadata(other), domains: ['corp.example'] }), 400, 'sso_domain_already_exists')
    fails(await admin('PUT', `/${made.id}`, { metadata_xml: metadata(other) }), 400, 'saml_entity_id_mismatch')
    fails(await admin('GET', '/00000000-0000-0000-0000-000000000000'), 404, 'sso_provider_not_found')
    assert.equal(ok(await admin('GET')).items.length, 1)
    // And from the page
    const owner = await socket.signIn()
    const listed = (await owner.as('GET', '/api/platform/auth/default/sso-providers')).json
    assert.deepEqual(listed.map((one) => [one.entityId, one.domains]), [[okta.name, ['corp.example', 'sub.corp.example']]])
    const second = await owner.as('POST', '/api/platform/auth/default/sso-providers', { body: { metadataXml: metadata(other), domains: 'other.example, second.example' } })
    assert.equal(second.status, 201, second.text)
    assert.equal((await owner.as('DELETE', `/api/platform/auth/default/sso-providers/${second.json.id}`)).status, 200)
    assert.equal((await owner.as('POST', '/api/platform/auth/default/sso-providers', { body: { domains: 'x.example' } })).status, 400)
  })
})

describe('a sign-in', () => {
  test('asks in a signed question, and believes the answer', async () => {
    const { url, query, xml, asked, state } = await begin()
    assert.ok(url.startsWith('https://idp.example.com/sso?app=1&x=2&SAMLRequest='))
    assert.match(xml, new RegExp(`<saml:Issuer>${base()}/metadata</saml:Issuer>`))
    const certificate = (await socket.send('GET', '/auth/v1/sso/saml/metadata')).text.match(/X509Certificate>([^<]+)/)[1]
    const part = url.slice(url.indexOf('SAMLRequest='), url.indexOf('&Signature='))
    assert.ok(createVerify('RSA-SHA256').update(part).verify(new X509Certificate(Buffer.from(certificate, 'base64')).publicKey, query.get('Signature'), 'base64'))
    const session = await back(response(okta, signed(assertion(okta, { asked }), okta), { asked }), state)
    assert.equal(session.to.origin + session.to.pathname, app)
    const claims = claimsOf(session.access_token)
    const { id } = ok(await admin('GET')).items[0]
    assert.deepEqual([claims.email, claims.amr[0].method, claims.amr[0].provider, claims.app_metadata.provider], ['ann@corp.example', 'sso/saml', id, `sso:${id}`])
    const user = ok(await me(session))
    assert.deepEqual([user.identities[0].provider, user.identities[0].id, user.user_metadata.iss], [`sso:${id}`, 'ann-1', okta.name])
    // The next time it is the same account, also under a new address
    const again = await come({ attributes: { email: 'ann.married@corp.example' } })
    assert.deepEqual([ok(await me(again)).id, ok(await me(again)).email], [user.id, 'ann.married@corp.example'])
  })
  test('gives a code to apps that ask for one, and by the ID of a company', async () => {
    const verifier = randomBytes(32).toString('hex')
    const { id } = ok(await admin('GET')).items[0]
    const { asked, state } = await begin({ provider_id: id, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 's256' })
    const { code, access_token } = await back(response(okta, signed(assertion(okta, { asked, session: ` SessionNotOnOrAfter="${at(3600)}"` }), okta), { asked }), state)
    assert.equal(access_token, undefined)
    const session = ok(await socket.send('POST', '/auth/v1/token?grant_type=pkce', { headers: socket.anon, body: { auth_code: code, code_verifier: verifier } }))
    assert.equal(claimsOf(session.access_token).amr[0].method, 'sso/saml')
  })
  test('works when the whole answer is signed, or both, or it is encrypted', async () => {
    const whole = await come({}, okta, (inner, asked) => signed(response(okta, inner.replace(/<ds:Signature.*?<\/ds:Signature>/, ''), { asked }), okta))
    ok(await me(whole))
    ok(await me(await come({}, okta, (inner, asked) => signed(response(okta, inner, { asked }), okta))))
    const locked = (certificate, cipher) => (inner, asked) => {
      const key = randomBytes(32)
      const iv = randomBytes(cipher === 'gcm' ? 12 : 16)
      const lock = createCipheriv(`aes-256-${cipher}`, key, iv)
      const text = Buffer.concat([iv, lock.update(inner), lock.final(), cipher === 'gcm' ? lock.getAuthTag() : Buffer.alloc(0)]).toString('base64')
      const sealed = publicEncrypt({ key: new X509Certificate(Buffer.from(certificate, 'base64')).publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, key).toString('base64')
      return response(okta, `<saml:EncryptedAssertion${A}><xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" Type="http://www.w3.org/2001/04/xmlenc#Element"><xenc:EncryptionMethod Algorithm="${cipher === 'gcm' ? 'http://www.w3.org/2009/xmlenc11#aes256-gcm' : 'http://www.w3.org/2001/04/xmlenc#aes256-cbc'}"/><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><xenc:EncryptedKey><xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/><xenc:CipherData><xenc:CipherValue>${sealed}</xenc:CipherValue></xenc:CipherData></xenc:EncryptedKey></ds:KeyInfo><xenc:CipherData><xenc:CipherValue>${text}</xenc:CipherValue></xenc:CipherData></xenc:EncryptedData></saml:EncryptedAssertion>`, { asked })
    }
    const ours = async () => (await socket.send('GET', '/auth/v1/sso/saml/metadata')).text.match(/X509Certificate>([^<]+)/)[1]
    assert.equal((await come({}, okta, locked(await ours(), 'gcm'))).error_code, 'saml_assertion_invalid', 'not before the owner allows it')
    await settings({ SAML_ALLOW_ENCRYPTED_ASSERTIONS: true })
    assert.match((await socket.send('GET', '/auth/v1/sso/saml/metadata')).text, /use="encryption"/)
    const our = await ours()
    for (const cipher of ['gcm', 'cbc']) ok(await me(await come({}, okta, locked(our, cipher))))
    // Encrypting takes only the public key, so it proves nothing
    assert.equal((await come({}, okta, (inner, asked) => locked(our, 'gcm')(inner.replace(/<ds:Signature.*?<\/ds:Signature>/, ''), asked))).error_code, 'saml_assertion_invalid')
    await settings({ SAML_ALLOW_ENCRYPTED_ASSERTIONS: false })
  })
  test('can begin at the company, and goes only where the app allows', async () => {
    const there = await back(response(okta, signed(assertion(okta), okta)), app)
    assert.equal(there.to.origin + there.to.pathname, app)
    ok(await me(there))
    assert.equal((await back(response(okta, signed(assertion(okta), okta)), 'https://evil.example/')).to.origin, 'https://app.example.com')
  })
  test('takes what the owner says about the attributes', async () => {
    const { id } = ok(await admin('GET')).items[0]
    ok(await admin('PUT', `/${id}`, { attribute_mapping: { keys: { email: { name: 'work' }, groups: { names: ['g', 'groups'], array: true }, plan: { default: 'pro' } } } }))
    const user = ok(await me(await come({ attributes: { email: 'wrong@corp.example', work: 'Right@Corp.Example', groups: ['a', 'b'] } })))
    assert.deepEqual([user.email, user.user_metadata.custom_claims], ['right@corp.example', { groups: ['a', 'b'], plan: 'pro' }])
    assert.equal((await come({ attributes: { email: 'only@corp.example' } })).error_code, 'saml_assertion_no_email')
    ok(await admin('PUT', `/${id}`, { attribute_mapping: {} }))
    // A name that is a mail address will do, one that is new each time will not
    assert.equal(ok(await me(await come({ name: 'bo@corp.example', format: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress', attributes: {} }))).email, 'bo@corp.example')
    assert.equal((await come({ name: 'xyz', format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' })).error_code, 'saml_assertion_no_user_id')
  })
  test('ends with the session at the company, and not at all for a company that is switched off', async () => {
    const { id } = ok(await admin('GET')).items[0]
    ok(await admin('PUT', `/${id}`, { disabled: true }))
    fails(await socket.send('POST', '/auth/v1/sso', { headers: socket.anon, body: { domain: 'corp.example' } }), 404, 'sso_provider_disabled')
    assert.equal((await back(response(okta, signed(assertion(okta), okta)))).error_code, 'saml_assertion_invalid')
    ok(await admin('PUT', `/${id}`, { disabled: false }))
    fails(await socket.send('POST', '/auth/v1/sso', { headers: socket.anon, body: { domain: 'nobody.example' } }), 404, 'sso_provider_not_found')
    fails(await socket.send('POST', '/auth/v1/sso', { headers: socket.anon, body: {} }), 400, 'validation_failed')
  })
  test('reads the keys at the address of the company again', async () => {
    // Over http only because the test has no certificate: the address goes in behind the back of the check
    const { id } = ok(await admin('GET')).items[0]
    const fresh = identity(okta.name + '#new')
    fresh.name = okta.name
    metadataOf = () => metadata(fresh)
    const owner = await socket.signIn()
    const sql = (query) => owner.as('POST', '/api/platform/pg-meta/default/query', { body: { query } })
    const set = await sql(`update auth.sso_providers set metadata_url = 'http://127.0.0.1:${web.address().port}/m', read_at = now() - interval '2 days' where id = '${id}'`)
    if (set.status >= 400) return // The table is closed to the SQL editor: then there is nothing to try
    const { asked, state } = await begin()
    await new Promise((r) => setTimeout(r, 700))
    ok(await me(await back(response(okta, signed(assertion(okta, { asked }), fresh), { asked }), state)))
    assert.equal((await come()).error_code, 'saml_assertion_invalid', 'the old key is out')
    ok(await admin('PUT', `/${id}`, { metadata_xml: metadata(okta) }))
    ok(await me(await come()))
  })
})

describe('an account of a company', () => {
  test('is another one than the account with the same address', async () => {
    const email = 'cho@corp.example'
    const own = await socket.user(email, 'a-long-Password-1')
    const session = await come({ name: 'cho', attributes: { email } })
    const cho = ok(await me(session))
    assert.notEqual(cho.id, own.id)
    // Each keeps its own way in
    const signIn = await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email, password: 'a-long-Password-1' } })
    assert.equal(ok(signIn).user.id, own.id)
    for (const body of [{ password: 'another-Password-2' }, { email: 'free@evil.example' }]) fails(await socket.send('PUT', '/auth/v1/user', { headers: { ...socket.anon, authorization: `Bearer ${session.access_token}` }, body }), 422, 'user_sso_managed')
    // And somebody new can still sign up with the address of an account that only a company opens
    ok(await me(await come({ name: 'dee', attributes: { email: 'dee@corp.example' } })))
    const dee = await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: 'dee@corp.example', email_confirm: true } })
    ok(dee)
    assert.equal((await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: 'dee@corp.example' } })).status, 422)
  })
  test('is not made where nobody may join', async () => {
    await settings({ DISABLE_SIGNUP: true })
    assert.equal((await come({ name: 'late', attributes: { email: 'late@corp.example' } })).error_code, 'signup_disabled')
    ok(await me(await come({ name: 'cho', attributes: { email: 'cho@corp.example' } })))
    await settings({ DISABLE_SIGNUP: false })
  })
})

describe('a lie is not believed', () => {
  const evil = { name: 'boss', attributes: { email: 'boss@corp.example' } }
  const unsigned = (change) => assertion(okta, change)
  const lies = {
    'without a signature': (asked) => response(okta, unsigned({ asked, ...evil }), { asked }),
    'signed with a key of the liar': (asked) => response(okta, signed(unsigned({ asked, ...evil }), other), { asked }),
    'changed after it was signed': (asked) => response(okta, signed(unsigned({ asked }), okta).replace('ann@corp.example', 'boss@corp.example'), { asked }),
    'from another identity provider': (asked) => response(okta, signed(assertion(okta, { asked, issuer: other.name }), okta), { asked }),
    'for another application': (asked) => response(okta, signed(unsigned({ asked, audience: 'https://other.example/metadata' }), okta), { asked }),
    'for no application': (asked) => response(okta, signed(unsigned({ asked, audience: null }), okta), { asked }),
    'for another address': (asked) => response(okta, signed(unsigned({ asked, recipient: 'https://other.example/acs' }), okta), { asked }),
    'whose envelope is for another address': (asked) => response(okta, signed(unsigned({ asked }), okta), { asked, to: 'https://other.example/acs' }),
    'too old': (asked) => response(okta, signed(unsigned({ asked, until: -400 }), okta), { asked }),
    'not valid yet': (asked) => response(okta, signed(unsigned({ asked, from: 400 }), okta), { asked }),
    'without an end': (asked) => response(okta, signed(unsigned({ asked, confirmed: false }), okta), { asked }),
    'to another question': (asked) => response(okta, signed(unsigned({ asked: '_other' }), okta), { asked }),
    'to no question': (asked) => response(okta, signed(unsigned({}), okta), { asked }),
    'of a sign-in that failed': (asked) => response(okta, signed(unsigned({ asked }), okta), { asked, status: 'Responder' }),
    'signed with SHA-1': (asked) => response(okta, signed(unsigned({ asked }), okta, { hash: 'sha1', method: 'http://www.w3.org/2000/09/xmldsig#rsa-sha1', digest: 'http://www.w3.org/2000/09/xmldsig#sha1' }), { asked }),
    'with a transform that takes parts away': (asked) => response(okta, signed(unsigned({ asked }), okta, { more: '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>true()</ds:XPath></ds:Transform>' }), { asked }),
    'with a DOCTYPE': (asked) => '<!DOCTYPE x>' + response(okta, signed(unsigned({ asked }), okta), { asked }),
    'in UTF-16': (asked) => Buffer.from('\ufeff' + response(okta, signed(unsigned({ asked }), okta), { asked }), 'utf16le'),
    // Signature wrapping: what is signed is there, and something else stands where it is read
    'with a second assertion in front': (asked) => response(okta, unsigned({ asked, ...evil }) + signed(unsigned({ asked }), okta), { asked }),
    'with a second assertion behind': (asked) => response(okta, signed(unsigned({ asked }), okta) + unsigned({ asked, ...evil }), { asked }),
    'with the signed one inside a false one': (asked) => {
      const real = signed(unsigned({ asked }), okta)
      const signature = real.match(/<ds:Signature.*?<\/ds:Signature>/)[0]
      return response(okta, unsigned({ asked, ...evil }).replace('</saml:Issuer>', `</saml:Issuer>${signature.replace('</ds:Signature>', `<ds:Object>${real.replace(signature, '')}</ds:Object></ds:Signature>`)}`), { asked })
    },
    'with the signed one in an extension': (asked) => response(okta, `<samlp:Extensions>${signed(unsigned({ asked }), okta)}</samlp:Extensions>` + unsigned({ asked, ...evil }), { asked }),
    'with the same ID twice': (asked) => {
      const real = signed(unsigned({ asked, id: '_same' }), okta)
      return response(okta, `<samlp:Extensions><x ID="_same"></x></samlp:Extensions>${real}`, { asked })
    },
    'with a signature of another part': (asked) => response(okta, signed(unsigned({ asked, ...evil }), okta, { to: '_elsewhere' }), { asked }),
    'with the signature of the envelope moved into it': (asked) => {
      const whole = signed(response(okta, unsigned({ asked }), { asked }), okta)
      const signature = whole.match(/<ds:Signature.*?<\/ds:Signature>/)[0]
      return response(okta, unsigned({ asked, ...evil }).replace('</saml:Issuer>', `</saml:Issuer>${signature}`), { asked })
    },
    'that is no answer at all': () => '<a/>',
    'that is empty': () => '',
    'that is a metadata document': () => metadata(okta),
  }
  // Each for its own reason, so that one check does not stand in for another
  const why = [/Neither the answer nor/, /not made with a key/, /changed after/, /from another identity provider/, /for another application/, /which application it is for/, /for another address/, /for another address/, /too old/, /not valid/, /too old/, /another question/, /another question/,
    /did not sign this person in: Responder/, /signed in a way/, /changes the document/, /DOCTYPE/, /not written in UTF-8/, /exactly one assertion/, /exactly one assertion/, /exactly one assertion/, /exactly one assertion/, /same ID/, /another part/, /another part/, /not an answer|exactly/, /empty/, /not an answer/]
  assert.equal(Object.keys(lies).length, why.length)
  for (const [index, [name, make]] of Object.entries(lies).entries()) {
    test(name, async () => {
      const before = (await reasons()).split('Company sign-in: ').length
      const { asked, state } = await begin()
      const got = await back(make(asked), state)
      assert.deepEqual([got.access_token, got.error_code], [undefined, 'saml_assertion_invalid'])
      assert.equal(got.to.origin + got.to.pathname, app)
      const log = (await reasons()).split('Company sign-in: ')
      assert.equal(log.length, before + 1)
      assert.match(log[1].slice(0, 300), why[index])
    })
  }
  test('used twice, also by somebody who caught it on its way', async () => {
    const { asked, state } = await begin()
    const xml = response(okta, signed(assertion(okta, { asked }), okta), { asked })
    ok(await me(await back(xml, state)))
    assert.equal((await back(xml, state)).error_code, 'saml_assertion_invalid')
    assert.equal((await back(xml)).error_code, 'saml_assertion_invalid')
    const alone = response(okta, signed(assertion(okta), okta))
    ok(await me(await back(alone)))
    assert.equal((await back(alone)).error_code, 'saml_assertion_invalid')
    assert.equal((await back(alone.replace(/ID="_r[^"]+"/, 'ID="_rnew"'))).error_code, 'saml_assertion_invalid', 'in another envelope')
  })
  test('a comment in a name does not make it another name', async () => {
    // Signed without comments, so the signature stays right. The name must stay whole too.
    const { asked, state } = await begin()
    const real = signed(assertion(okta, { asked, name: 'ann@corp.example.evil.example', attributes: { email: 'ann@corp.example.evil.example' } }), okta)
    const user = ok(await me(await back(response(okta, real.replaceAll('ann@corp.example.evil', 'ann@corp.example<!-- x -->.evil'), { asked }), state)))
    assert.equal(user.email, 'ann@corp.example.evil.example')
  })
  test('an answer of one company is worth nothing at another', async () => {
    const second = ok(await admin('POST', '', { type: 'saml', metadata_xml: metadata(other), domains: ['other.example'] }), 201)
    const { asked, state } = await begin({ domain: 'corp.example' })
    // A real answer of the other company, brought to a question for this one
    assert.equal((await back(response(other, signed(assertion(other, { asked, name: 'ann-1' }), other), { asked }), state)).error_code, 'saml_assertion_invalid')
    // The same name at two companies is two people
    const mine = await begin({ domain: 'other.example' })
    const theirs = ok(await me(await back(response(other, signed(assertion(other, { asked: mine.asked, name: 'cho', attributes: { email: 'cho@corp.example' } }), other), { asked: mine.asked }), mine.state)))
    const ours = ok(await me(await come({ name: 'cho', attributes: { email: 'cho@corp.example' } })))
    assert.notEqual(theirs.id, ours.id)
    ok(await admin('DELETE', `/${second.id}`))
    ok(await socket.send('GET', `/auth/v1/admin/users/${theirs.id}`, { headers: socket.service }))
  })
})

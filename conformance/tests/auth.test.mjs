import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { requires } from '../src/capabilities.mjs'
import { anonClient, call, createUser, deleteUser, serviceClient, uniqueEmail } from '../src/clients.mjs'
import { serviceKey, url } from '../src/env.mjs'

const admin = serviceClient()
const decode = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))

describe('auth: settings', () => {
  test('settings are readable with the anon key', async () => {
    const answer = await call('/auth/v1/settings')
    expect(answer.status).toBe(200)
    expect(typeof answer.json.disable_signup).toBe('boolean')
    expect(typeof answer.json.external).toBe('object')
  })

  test('health answers without a session', async () => {
    const answer = await call('/auth/v1/health')
    expect(answer.status).toBe(200)
  })
})

describe('auth: addresses that are called without an API key', () => {
  // A sign-in provider sends the browser back with no key, and an app starts a provider
  // sign-in by sending the browser, which has none either
  test.each(['/auth/v1/callback', '/auth/v1/authorize?provider=github'])(
    '%s is not stopped at the gateway',
    async (path) => {
      const answer = await fetch(`${url}${path}`, { redirect: 'manual' })
      expect(answer.status).not.toBe(401)
      expect(answer.status).toBeLessThan(500)
    }
  )

  test('the public keys are readable', async () => {
    const answer = await call('/auth/v1/.well-known/jwks.json', { key: null })
    expect(answer.status).toBe(200)
    expect(Array.isArray(answer.json.keys)).toBe(true)
  })

  test.each([
    '/auth/v1/user',
    '/auth/v1/admin/users',
    '/auth/v1/admin/custom-providers',
    '/auth/v1/admin/sso/providers',
    '/auth/v1/admin/oauth/clients',
    '/auth/v1/oauth/authorizations/00000000-0000-0000-0000-000000000000',
  ])('%s still needs a key', async (path) => {
    const answer = await call(path, { key: null })
    expect(answer.status).toBe(401)
  })
})

describe('auth: sign-in providers and SSO are managed with the service key only', () => {
  test.each(['/auth/v1/admin/custom-providers', '/auth/v1/admin/sso/providers'])(
    '%s refuses the anon key',
    async (path) => {
      const answer = await call(path)
      expect([401, 403]).toContain(answer.status)
    }
  )

  test('custom providers are listed for the service key', async () => {
    const answer = await call('/auth/v1/admin/custom-providers', { key: serviceKey })
    expect(answer.status).toBe(200)
    expect(Array.isArray(answer.json.providers)).toBe(true)
  })
})

describe('auth: managing users with the service key', () => {
  const ids = []
  afterAll(async () => {
    for (const id of ids) await deleteUser(id)
  })

  test('createUser makes a confirmed user with metadata', async (context) => {
    await requires(context, 'auth.admin')
    const email = uniqueEmail('admin')
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password: 'correct horse battery',
      email_confirm: true,
      user_metadata: { nickname: 'conf' },
      app_metadata: { plan: 'pro' },
    })
    expect(error).toBeNull()
    expect(data.user.email).toBe(email)
    expect(data.user.email_confirmed_at).toBeTruthy()
    expect(data.user.user_metadata).toMatchObject({ nickname: 'conf' })
    expect(data.user.app_metadata).toMatchObject({ plan: 'pro' })
    expect(data.user.role).toBe('authenticated')
    ids.push(data.user.id)
  })

  test('getUserById and listUsers find the user', async (context) => {
    await requires(context, 'auth.admin')
    const one = await admin.auth.admin.getUserById(ids[0])
    expect(one.error).toBeNull()
    expect(one.data.user.id).toBe(ids[0])
    const list = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
    expect(list.error).toBeNull()
    expect(list.data.users.some((user) => user.id === ids[0])).toBe(true)
  })

  test('updateUserById changes the password and metadata', async (context) => {
    await requires(context, 'auth.admin')
    const { data, error } = await admin.auth.admin.updateUserById(ids[0], {
      password: 'a brand new password',
      user_metadata: { nickname: 'renamed' },
    })
    expect(error).toBeNull()
    expect(data.user.user_metadata.nickname).toBe('renamed')
    const signIn = await anonClient().auth.signInWithPassword({
      email: data.user.email,
      password: 'a brand new password',
    })
    expect(signIn.error).toBeNull()
  })

  test('creating the same email twice is refused', async (context) => {
    await requires(context, 'auth.admin')
    const first = await admin.auth.admin.getUserById(ids[0])
    const { data, error } = await admin.auth.admin.createUser({
      email: first.data.user.email,
      password: 'correct horse battery',
      email_confirm: true,
    })
    expect(data.user).toBeNull()
    expect(error.status).toBe(422)
    expect(error.code).toBe('email_exists')
  })

  test('deleteUser removes the user', async (context) => {
    await requires(context, 'auth.admin')
    const { error } = await admin.auth.admin.deleteUser(ids[0])
    expect(error).toBeNull()
    const gone = await admin.auth.admin.getUserById(ids[0])
    expect(gone.data.user).toBeNull()
    expect(gone.error.status).toBe(404)
  })

  test('the anon key cannot manage users', async (context) => {
    await requires(context, 'auth.admin')
    const { data, error } = await anonClient().auth.admin.listUsers()
    expect(data.users).toEqual([])
    expect([401, 403]).toContain(error.status)
  })
})

describe('auth: password sign-in', () => {
  let user
  beforeAll(async () => {
    user = await createUser('password', { user_metadata: { colour: 'green' } })
  })
  afterAll(async () => {
    await deleteUser(user?.id)
  })

  test('signInWithPassword returns a session and the user', async () => {
    const { session } = user
    expect(session.token_type).toBe('bearer')
    expect(typeof session.access_token).toBe('string')
    expect(typeof session.refresh_token).toBe('string')
    expect(session.expires_in).toBeGreaterThan(0)
    expect(session.user.id).toBe(user.id)
    expect(session.user.email).toBe(user.email)
  })

  test('the access token is a JWT that names the user and the role', async () => {
    const claims = decode(user.session.access_token)
    expect(claims.sub).toBe(user.id)
    expect(claims.role).toBe('authenticated')
    expect(claims.aud).toBe('authenticated')
    expect(claims.email).toBe(user.email)
    expect(claims.user_metadata).toMatchObject({ colour: 'green' })
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000)
    expect(JSON.parse(Buffer.from(user.session.access_token.split('.')[0], 'base64url')).alg).toBe('HS256')
  })

  test('a wrong password is refused with invalid_credentials', async () => {
    const { data, error } = await anonClient().auth.signInWithPassword({
      email: user.email,
      password: 'not the password',
    })
    expect(data.session).toBeNull()
    expect(error.status).toBe(400)
    expect(error.code).toBe('invalid_credentials')
  })

  test('an unknown email is refused the same way', async () => {
    const { error } = await anonClient().auth.signInWithPassword({
      email: uniqueEmail('ghost'),
      password: 'whatever it is',
    })
    expect(error.status).toBe(400)
    expect(error.code).toBe('invalid_credentials')
  })

  test('getUser returns the user the token belongs to', async () => {
    const { data, error } = await user.client.auth.getUser()
    expect(error).toBeNull()
    expect(data.user.id).toBe(user.id)
  })

  test('getUser refuses a token that was tampered with', async () => {
    const forged = `${user.session.access_token.slice(0, -4)}AAAA`
    const { data, error } = await anonClient().auth.getUser(forged)
    expect(data.user).toBeNull()
    expect([401, 403]).toContain(error.status)
  })

  test('updateUser changes the metadata of the signed-in user', async () => {
    const { data, error } = await user.client.auth.updateUser({ data: { colour: 'blue' } })
    expect(error).toBeNull()
    expect(data.user.user_metadata.colour).toBe('blue')
  })

  test('refreshSession gives a new access token and a new refresh token', async () => {
    const before = user.session
    const { data, error } = await user.client.auth.refreshSession()
    expect(error).toBeNull()
    expect(data.session.refresh_token).not.toBe(before.refresh_token)
    expect(data.session.user.id).toBe(user.id)
    const check = await user.client.auth.getUser()
    expect(check.error).toBeNull()
  })

  test('signOut ends the session, so its refresh token stops working', async () => {
    const other = anonClient()
    const signIn = await other.auth.signInWithPassword({ email: user.email, password: user.password })
    const refreshToken = signIn.data.session.refresh_token
    const { error } = await other.auth.signOut()
    expect(error).toBeNull()
    const again = await call('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: { refresh_token: refreshToken },
    })
    expect(again.status).toBe(400)
  })
})

describe('auth: links and one-time codes', () => {
  let userId
  afterAll(async () => {
    await deleteUser(userId)
  })

  test('a sign-in link made by the service key signs the user in', async (context) => {
    await requires(context, 'auth.admin', 'auth.magic_link')
    const email = uniqueEmail('link')
    const created = await admin.auth.admin.createUser({ email, email_confirm: true })
    userId = created.data.user.id
    const { data, error } = await admin.auth.admin.generateLink({ type: 'magiclink', email })
    expect(error).toBeNull()
    expect(data.properties.hashed_token).toBeTruthy()
    const verified = await anonClient().auth.verifyOtp({
      type: 'magiclink',
      token_hash: data.properties.hashed_token,
    })
    expect(verified.error).toBeNull()
    expect(verified.data.session.user.id).toBe(userId)
  })

  test('a code cannot be used twice', async (context) => {
    await requires(context, 'auth.admin', 'auth.magic_link')
    const created = await admin.auth.admin.getUserById(userId)
    const { data } = await admin.auth.admin.generateLink({
      type: 'magiclink',
      email: created.data.user.email,
    })
    const first = await anonClient().auth.verifyOtp({
      type: 'magiclink',
      token_hash: data.properties.hashed_token,
    })
    expect(first.error).toBeNull()
    const second = await anonClient().auth.verifyOtp({
      type: 'magiclink',
      token_hash: data.properties.hashed_token,
    })
    expect(second.data.session).toBeNull()
    expect(second.error.status).toBe(403)
  })
})

describe('auth: public signup', () => {
  const ids = []
  afterAll(async () => {
    for (const id of ids) await deleteUser(id)
  })

  test('signUp follows the install setting', async () => {
    const settings = (await call('/auth/v1/settings')).json
    const email = uniqueEmail('signup')
    const { data, error } = await anonClient().auth.signUp({ email, password: 'a long password 1' })
    if (settings.disable_signup) {
      expect(data.user).toBeNull()
      expect(error.status).toBe(422)
      expect(error.code).toBe('signup_disabled')
      return
    }
    expect(error).toBeNull()
    expect(data.user.email).toBe(email)
    ids.push(data.user.id)
    // With confirmation on there is no session until the email is confirmed
    if (settings.mailer_autoconfirm) expect(data.session).not.toBeNull()
    else expect(data.session).toBeNull()
  })

  test('signInAnonymously follows the install setting', async (context) => {
    const settings = (await call('/auth/v1/settings')).json
    const { data, error } = await anonClient().auth.signInAnonymously()
    if (!settings.external.anonymous_users) {
      expect(data.session).toBeNull()
      expect(error.status).toBe(422)
      expect(error.code).toBe('anonymous_provider_disabled')
      return
    }
    await requires(context, 'auth.anonymous')
    expect(error).toBeNull()
    expect(data.user.is_anonymous).toBe(true)
    ids.push(data.user.id)
  })
})

describe('auth: wrong passwords are limited', () => {
  let user
  afterAll(async () => {
    if (user) await deleteUser(user.id)
  })

  test('repeated wrong passwords are refused with 429, and others can still sign in', async (context) => {
    await requires(context, 'auth.admin')
    user = await createUser('guessed')
    const other = await createUser('bystander')
    const signIn = (email, password) =>
      call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password } })

    let status = 0
    let attempts = 0
    while (status !== 429 && attempts < 60) {
      status = (await signIn(user.email, `wrong-${attempts}`)).status
      attempts += 1
    }
    expect(status).toBe(429)
    // The right password is refused as well while the account is locked from here
    expect((await signIn(user.email, user.password)).status).toBe(429)
    // Another account is not affected
    expect((await signIn(other.email, other.password)).status).toBe(200)
    await deleteUser(other.id)
  })
})

describe('auth: keys', () => {
  test('the service key is a JWT with the service_role role, or a secret key made in the dashboard', () => {
    // A key made in the dashboard is random text that the gateway swaps for the token
    if (serviceKey.startsWith('sb_secret_')) return
    expect(decode(serviceKey).role).toBe('service_role')
  })

  test('a key nobody made is refused', async () => {
    for (const key of ['sb_publishable_madeupmadeupmadeupmadeup', 'sb_secret_madeupmadeupmadeupmadeup']) {
      const answer = await call('/auth/v1/settings', { key })
      expect(answer.status).toBe(401)
    }
  })

  test('a request with no key is refused', async () => {
    const answer = await call('/auth/v1/settings', { key: null })
    expect(answer.status).toBe(401)
  })
})

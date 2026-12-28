import crypto from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

// Studio refuses unsafe input before it is stored; the runtime refuses it again
import * as studio from '../lib/api/self-hosted/functions/validate.ts'
import {
  bearerOf,
  createLogShipper,
  isSafeFilePath,
  keysFrom,
  RESERVED_ENV,
  routeOf,
  SLUG_PATTERN,
  slugOfServicePath,
  TokenError,
  verifyToken,
  verifyWithAny,
  versionFolder,
  workerEnv,
} from './main/lib.js'

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function token(claims, secret, header = { alg: 'HS256', typ: 'JWT' }) {
  const data = `${b64(header)}.${b64(claims)}`
  return `${data}.${crypto.createHmac('sha256', secret).update(data).digest('base64url')}`
}
const SECRET = 'a-secret-of-this-project-0123456789'

describe('the same rules as Studio', () => {
  it('uses the same patterns', () => {
    expect(SLUG_PATTERN.source).toBe(studio.SLUG_PATTERN.source)
    expect(RESERVED_ENV.source).toBe(studio.RESERVED_ENV.source)
  })
  it('agrees on file paths', () => {
    for (const path of [
      'index.ts',
      'a/b.ts',
      '../x',
      '/x',
      'a b',
      '',
      'a//b',
      '.',
      'x\\y',
      '@scope/a.ts',
    ]) {
      expect(isSafeFilePath(path), path).toBe(studio.isSafeFilePath(path))
    }
  })
})

describe('routeOf', () => {
  it('reads the function name from the first part of the path', () => {
    expect(routeOf('/hello')).toEqual({ slug: 'hello' })
    expect(routeOf('/hello/world/again')).toEqual({ slug: 'hello' })
    expect(routeOf('/send-mail_2')).toEqual({ slug: 'send-mail_2' })
  })
  it('refuses names that could leave the functions folder', () => {
    expect(routeOf('/')).toBeNull()
    expect(routeOf('/..')).toBeNull()
    expect(routeOf('/%2e%2e')).toBeNull()
    expect(routeOf('/a%2Fb')).toBeNull()
    expect(routeOf('/_internal')).toBeNull()
    expect(routeOf('/%E0%A4%A')).toBeNull()
  })
})

describe('isSafeFilePath', () => {
  it('accepts relative paths', () => {
    expect(isSafeFilePath('index.ts')).toBe(true)
    expect(isSafeFilePath('lib/deep/util.ts')).toBe(true)
  })
  it('refuses anything that points outside', () => {
    for (const path of [
      '',
      '/etc/passwd',
      '../x',
      'a/../../x',
      'a\\b',
      'a//b',
      './x',
      'a b',
      'x\0y',
    ]) {
      expect(isSafeFilePath(path), path).toBe(false)
    }
  })
})

describe('verifyToken', () => {
  it('accepts a token signed with the project secret', async () => {
    const claims = await verifyToken(token({ role: 'anon' }, SECRET), SECRET)
    expect(claims.role).toBe('anon')
  })
  it('refuses another secret, an expired token and other algorithms', async () => {
    await expect(verifyToken(token({ role: 'anon' }, 'other'), SECRET)).rejects.toThrow(TokenError)
    const expired = token({ exp: Math.floor(Date.now() / 1000) - 5 }, SECRET)
    await expect(verifyToken(expired, SECRET)).rejects.toThrow(/expired/)
    const none = `${b64({ alg: 'none' })}.${b64({ role: 'service_role' })}.`
    await expect(verifyToken(none, SECRET)).rejects.toThrow(/HS256/)
    const rs = token({ role: 'service_role' }, SECRET, { alg: 'RS256' })
    await expect(verifyToken(rs, SECRET)).rejects.toThrow(/HS256/)
    await expect(verifyToken('not-a-token', SECRET)).rejects.toThrow(TokenError)
    await expect(verifyToken(undefined, SECRET)).rejects.toThrow(TokenError)
  })
  it('refuses a token whose claims were changed after signing', async () => {
    const [header, , signature] = token({ role: 'anon' }, SECRET).split('.')
    const forged = `${header}.${b64({ role: 'service_role' })}.${signature}`
    await expect(verifyToken(forged, SECRET)).rejects.toThrow(/not signed/)
  })
})

describe('bearerOf', () => {
  it('reads the token of a request', () => {
    expect(bearerOf(new Headers({ Authorization: 'Bearer abc.def.ghi' }))).toBe('abc.def.ghi')
    expect(bearerOf(new Headers({ authorization: 'bearer  x ' }))).toBe('x')
    expect(bearerOf(new Headers({ apikey: 'x' }))).toBeNull()
    expect(bearerOf(new Headers({ Authorization: 'Basic abc' }))).toBeNull()
  })
})

describe('workerEnv', () => {
  const settings = {
    ref: 'default',
    apiUrl: 'http://kong:8000',
    publicUrl: 'https://api.example.com',
    anonKey: 'anon',
    serviceKey: 'service',
    jwtSecret: SECRET,
  }
  it('gives a function the project keys and its secrets, never the signing secret', () => {
    const env = Object.fromEntries(workerEnv(settings, { STRIPE_KEY: 'sk' }))
    expect(env).toEqual({
      STRIPE_KEY: 'sk',
      SUPABASE_URL: 'http://kong:8000',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      SOCKET_PUBLIC_URL: 'https://api.example.com',
      SOCKET_PROJECT_REF: 'default',
    })
    expect(JSON.stringify(env)).not.toContain(SECRET)
  })
  it('does not let a secret replace what the runtime sets', () => {
    const env = Object.fromEntries(
      workerEnv(settings, { SUPABASE_URL: 'http://evil', SOCKET_PROJECT_REF: 'x', DENO_DIR: '/' })
    )
    expect(env.SUPABASE_URL).toBe('http://kong:8000')
    expect(env.SOCKET_PROJECT_REF).toBe('default')
    expect(env.DENO_DIR).toBeUndefined()
  })
})

describe('folders', () => {
  it('names a folder per version and finds the function of a folder again', () => {
    const folder = versionFolder('/work', 'hello', 3, 'ab12')
    expect(folder).toBe('/work/hello/3-ab12')
    expect(slugOfServicePath('/work', folder)).toBe('hello')
    expect(slugOfServicePath('/work', '/elsewhere/hello/1')).toBeNull()
    expect(slugOfServicePath('/work', undefined)).toBeNull()
  })
})

describe('createLogShipper', () => {
  const manual = () => 0
  it('sends lines in batches and keeps them when Studio is away', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined)
    const logs = createLogShipper({ send, batch: 2, timer: manual })
    logs.push({ n: 1 })
    logs.push({ n: 2 })
    logs.push({ n: 3 })
    await logs.flush()
    expect(logs.size()).toBe(3)
    await logs.flush()
    expect(send).toHaveBeenLastCalledWith([{ n: 1 }, { n: 2 }])
    expect(logs.size()).toBe(1)
  })
  it('drops the oldest lines beyond its limit', () => {
    const logs = createLogShipper({ send: vi.fn(), limit: 2, timer: manual })
    logs.push({ n: 1 })
    logs.push({ n: 2 })
    logs.push({ n: 3 })
    expect(logs.size()).toBe(2)
  })
})

describe('the keys of a project whose signing secret was replaced', () => {
  const own = { anonKey: 'anon-1', serviceKey: 'service-1', jwtSecret: SECRET }
  const NEW = 'the-next-secret-of-this-project-0123'

  it('are the ones the service was started with until then', () => {
    expect(keysFrom(own, null)).toEqual({
      anonKey: 'anon-1',
      serviceKey: 'service-1',
      jwtSecrets: [SECRET],
      publicKeys: [],
    })
    expect(keysFrom({ ...own, otherSecrets: JSON.stringify([NEW]) }, null).jwtSecrets).toEqual([
      SECRET,
      NEW,
    ])
  })

  it('come from the file when there is one', () => {
    const file = { anonKey: 'anon-2', serviceKey: 'service-2', acceptedSecrets: [SECRET, NEW] }
    expect(keysFrom(own, JSON.stringify(file))).toEqual({
      anonKey: 'anon-2',
      serviceKey: 'service-2',
      jwtSecrets: [SECRET, NEW],
      publicKeys: [],
    })
    for (const acceptedSecrets of [undefined, [], [''], 'text']) {
      expect(() => keysFrom(own, JSON.stringify({ ...file, acceptedSecrets }))).toThrow(/damaged/)
    }
  })

  it('check a token with each secret, and nothing else', async () => {
    for (const secret of [SECRET, NEW]) {
      const claims = await verifyWithAny(token({ role: 'anon' }, secret), [SECRET, NEW])
      expect(claims.role).toBe('anon')
    }
    await expect(verifyWithAny(token({}, SECRET), [NEW])).rejects.toThrow(/not signed by this/)
    await expect(verifyWithAny(token({}, 'x'), [SECRET, NEW])).rejects.toThrow(TokenError)
    await expect(verifyWithAny(token({ exp: 1 }, NEW), [SECRET, NEW])).rejects.toThrow(/expired/)
    await expect(verifyWithAny(token({}, SECRET), [])).rejects.toThrow(TokenError)
  })
})

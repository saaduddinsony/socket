import { describe, expect, it } from 'vitest'

import { sinceAfter } from './log-collector.mjs'
import {
  buildRecord,
  containerIdentity,
  knownSecretsPattern,
  LogStreamReader,
  normalizeLevel,
  projectFromPath,
  redact,
  REMOVED,
  secretValuesFromEnv,
} from './log-lines.mjs'

// Made here and not written out, so that scans for real keys in the repository stay quiet
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = `${part({ alg: 'HS256' })}.${part({ role: 'service_role' })}.c2lnbmF0dXJl`
const githubToken = `${'gh'}p_${'abcdefghijklmnopqrstuvwxyz0123456789'}`
const record = (line, extra = {}) =>
  buildRecord({
    line,
    service: 'kong',
    project: 'default',
    time: '2026-12-27T00:00:00.000000001Z',
    stream: 'stdout',
    ...extra,
  })

describe('redact', () => {
  it.each([
    ['a signed token anywhere', `apikey header was ${jwt} today`, jwt],
    ['a bearer header', 'Authorization: Bearer abcdef0123456789', 'abcdef0123456789'],
    ['a password in an address', 'postgres://postgres:hunter2pass@db:5432/postgres', 'hunter2pass'],
    ['a password in SQL', `ALTER ROLE app WITH PASSWORD 'hunter2pass'`, 'hunter2pass'],
    ['a token in a query string', 'GET /auth/v1/verify?token=abc123def&type=signup', 'abc123def'],
    ['a refresh token in a form', 'grant_type=refresh_token&refresh_token=v1.MRjabc', 'v1.MRjabc'],
    ['a sign-in code handed back', 'GET /callback?code=4/0AbCdEf&state=xyz987', '4/0AbCdEf'],
    ['a password in JSON', '{"email":"a@b.co","password":"hunter2pass"}', 'hunter2pass'],
    ['a cookie header', 'cookie: socket-session=abc.def.ghi; other=1', 'abc.def.ghi'],
    ['an OpenAI key', 'using sk-proj-abcdefghijklmnop1234', 'sk-proj-abcdefghijklmnop1234'],
    ['a GitHub token', `pushed with ${githubToken}`, githubToken.slice(0, 20)],
    ['a signed storage address', '/object/sign/a.png?X-Amz-Signature=deadbeef01', 'deadbeef01'],
  ])('removes %s', (_, text, secret) => {
    const cleaned = redact(text)
    expect(cleaned).not.toContain(secret)
    expect(cleaned).toContain(REMOVED)
  })

  it('leaves ordinary lines as they were', () => {
    for (const text of [
      'GET /rest/v1/todos?select=*&order=id.desc 200',
      'duplicate key value violates unique constraint "todos_pkey"',
      'Key (id)=(5) already exists.',
      'error code=400 while reading the token table',
      'connection authorized: user=postgres database=postgres',
    ]) {
      expect(redact(text)).toBe(text)
    }
  })

  it('removes the values this server uses as secrets, whatever the line looks like', () => {
    const values = secretValuesFromEnv([
      'JWT_SECRET=a-very-long-jwt-secret-value',
      'POSTGRES_PASSWORD=Sup3rDbPassword',
      'DATABASE_URL=postgres://auth:Url%21Pass9@db:5432/postgres',
      'SMTP_PASS=short',
      'GOTRUE_JWT_EXP=3600',
      'API_EXTERNAL_URL=https://api.example.com',
      'LOG_LEVEL_KEY=true',
    ])
    expect([...values].sort()).toEqual(
      ['Sup3rDbPassword', 'Url!Pass9', 'Url%21Pass9', 'a-very-long-jwt-secret-value'].sort()
    )
    const known = knownSecretsPattern(values)
    const cleaned = redact('boot with Sup3rDbPassword and a-very-long-jwt-secret-value', { known })
    expect(cleaned).toBe(`boot with ${REMOVED} and ${REMOVED}`)
    expect(knownSecretsPattern(new Set())).toBeNull()
  })

  it('hides email addresses and the end of IP addresses only when asked to', () => {
    const text = 'login of jane.doe@example.com from 203.0.113.77'
    expect(redact(text)).toBe(text)
    expect(redact(text, { hidePersonal: true })).toBe('login of j***@example.com from 203.0.x.x')
  })
})

describe('buildRecord', () => {
  it('reads a gateway request, and files it under the project in its address', () => {
    const line = `172.18.0.1 - - [27/Dec/2026:00:00:00 +0000] "GET /projects/abcdefghijklmnopqrst/rest/v1/todos?apikey=${jwt} HTTP/1.1" 200 12 "-" "curl/8"`
    expect(record(line)).toEqual({
      _time: '2026-12-27T00:00:00.000000001Z',
      _msg: `GET /projects/abcdefghijklmnopqrst/rest/v1/todos?apikey=${REMOVED} 200`,
      project: 'abcdefghijklmnopqrst',
      service: 'kong',
      level: 'info',
      stream: 'stdout',
      client: '172.18.0.1',
      method: 'GET',
      path: '/projects/abcdefghijklmnopqrst/rest/v1/todos',
      status: '200',
      bytes: '12',
      user_agent: 'curl/8',
    })
  })

  it('drops the pre-auth connection noise the database logs, keeping the real records', () => {
    const at = '2026-12-27 00:00:00.000 UTC [77]'
    // The health check and port probes produce these every few seconds, with no user.
    expect(record(`${at} LOG:  connection received: host=127.0.0.1 port=54000`, { service: 'db' })).toBeNull()
    expect(record(`${at} LOG:  incomplete startup packet`, { service: 'db' })).toBeNull()
    // The useful records are kept.
    const authorized = record(
      `${at} LOG:  connection authorized: user=app_user database=postgres application_name=myapp`,
      { service: 'db' }
    )
    expect(authorized?._msg).toContain('connection authorized')
    expect(record(`${at} LOG:  disconnection: session time: 0:00:01.5 user=app_user database=postgres`, { service: 'db' })).not.toBeNull()
    // Only the database service is filtered; the same words elsewhere are kept.
    expect(record(`${at} LOG:  connection received: host=127.0.0.1 port=1`, { service: 'kong' })).not.toBeNull()
  })

  it('takes the level of a request from its status', () => {
    const line = (status) => `10.0.0.1 - - [x] "POST /auth/v1/token HTTP/1.1" ${status} 5 "-" "-"`
    expect(record(line(204)).level).toBe('info')
    expect(record(line(401)).level).toBe('warn')
    expect(record(line(502)).level).toBe('error')
  })

  it('reads the level of text lines from each service', () => {
    expect(record('2026/12/27 00:00:00 [error] 1#0: *1 upstream timed out').level).toBe('error')
    expect(
      record('2026-12-27 00:00:00.000 UTC [77] ERROR:  relation "x" does not exist', {
        service: 'db',
      }).level
    ).toBe('error')
    expect(
      record('2026-12-27 00:00:00.000 UTC [77] LOG:  checkpoint starting: time', { service: 'db' })
        .level
    ).toBe('info')
    expect(record('00:00:00.000 [warning] tenant not found', { service: 'realtime' }).level).toBe(
      'warn'
    )
    expect(
      record('INFO:     Application startup complete.', { service: 'project-api' }).level
    ).toBe('info')
    expect(record('just some words').level).toBe('info')
  })

  it('does not keep the dashboard reading its own logs or fetching its own files', () => {
    const line = (path, status = 200) =>
      `10.0.0.1 - - [x] "GET ${path} HTTP/1.1" ${status} 5 "-" "-"`
    expect(record(line('/api/platform/projects/default/logs?search=secret-thing'))).toBeNull()
    expect(record(line('/api/platform/projects/default/logs/chart'))).toBeNull()
    expect(record(line('/_next/static/chunks/main.js'))).toBeNull()
    // Failures and everything else stay
    expect(
      record(
        '10.0.0.1 - - [x] "POST /api/platform/projects/default/logs/destinations HTTP/1.1" 201 5 "-" "-"'
      )
    ).not.toBeNull()
    expect(record(line('/api/platform/projects/default/logs', 500))).not.toBeNull()
    expect(record(line('/api/platform/projects/default/settings'))).not.toBeNull()
    expect(record(line('/rest/v1/logs'))).not.toBeNull()
    // Only the gateway's lines are judged this way
    expect(record(line('/_next/static/x.js'), { service: 'studio' })).not.toBeNull()
  })

  it('gives a line that continues another the level of that line', () => {
    expect(record('\tat handler (file.js:1:1)', { previousLevel: 'error' }).level).toBe('error')
  })

  it('reads JSON lines, keeps useful fields and never headers or bodies', () => {
    const line = JSON.stringify({
      level: 'warning',
      msg: 'invalid login',
      time: '2026-12-27T00:00:00Z',
      method: 'POST',
      path: '/token',
      status: 400,
      password: 'hunter2pass',
      headers: { authorization: `Bearer ${jwt}` },
      req: { method: 'POST', url: '/token', headers: { cookie: 'a=b' } },
      body: { email: 'a@b.co' },
    })
    const result = record(line, { service: 'auth' })
    expect(result._msg).toBe('invalid login | POST /token 400')
    expect(result.level).toBe('warn')
    expect(result.password).toBe(REMOVED)
    expect(result['req.url']).toBe('/token')
    expect(JSON.stringify(result)).not.toContain(jwt)
    expect(JSON.stringify(result)).not.toContain('a=b')
    expect(Object.keys(result).some((name) => name.includes('headers') || name === 'body')).toBe(
      false
    )
  })

  it('reads numeric levels and marks a server error as an error', () => {
    expect(record('{"level":50,"msg":"boom"}', { service: 'storage' }).level).toBe('error')
    expect(
      record('{"level":30,"msg":"done","res":{"statusCode":503}}', { service: 'storage' }).level
    ).toBe('error')
    expect(record('{"level":"info","msg":"done","status":400}', { service: 'auth' }).level).toBe(
      'warn'
    )
  })

  it('cannot be made to file a line under another project or service', () => {
    const result = record(
      '{"msg":"x","project":"other","service":"db","_time":"1999","level":"info"}'
    )
    expect(result.project).toBe('default')
    expect(result.service).toBe('kong')
    expect(result._time).toBe('2026-12-27T00:00:00.000000001Z')
  })

  it('drops empty lines, strips colours and cuts very long lines', () => {
    expect(record('   ')).toBeNull()
    expect(record('\u001b[31mred\u001b[0m')._msg).toBe('red')
    expect(record('x'.repeat(20000))._msg.length).toBe(8001)
  })
})

describe('normalizeLevel', () => {
  it('maps what loggers call their levels', () => {
    expect(normalizeLevel('FATAL')).toBe('error')
    expect(normalizeLevel('warning')).toBe('warn')
    expect(normalizeLevel('LOG')).toBe('info')
    expect(normalizeLevel(40)).toBe('warn')
    expect(normalizeLevel('verbose')).toBeUndefined()
  })
})

describe('LogStreamReader', () => {
  const frame = (kind, text) => {
    const body = Buffer.from(text)
    const head = Buffer.alloc(8)
    head[0] = kind
    head.writeUInt32BE(body.length, 4)
    return Buffer.concat([head, body])
  }

  it('puts lines together that arrive in pieces', () => {
    const seen = []
    const reader = new LogStreamReader((entry) => seen.push(entry))
    const all = Buffer.concat([
      frame(1, '2026-12-27T00:00:00.1Z first li'),
      frame(1, 'ne\n2026-12-27T00:00:00.2Z second\n'),
      frame(2, '2026-12-27T00:00:00.3Z oops\n'),
    ])
    // Fed three bytes at a time, as a slow connection would
    for (let at = 0; at < all.length; at += 3) reader.push(all.subarray(at, at + 3))
    expect(seen).toEqual([
      { stream: 'stdout', time: '2026-12-27T00:00:00.1Z', line: 'first line' },
      { stream: 'stdout', time: '2026-12-27T00:00:00.2Z', line: 'second' },
      { stream: 'stderr', time: '2026-12-27T00:00:00.3Z', line: 'oops' },
    ])
  })
})

describe('which containers are followed', () => {
  it('knows the default stack and the stacks of projects, and nothing else', () => {
    expect(containerIdentity('/default-kong')).toEqual({ project: 'default', service: 'kong' })
    expect(containerIdentity('socket-abcdefghijklmnopqrst-auth')).toEqual({
      project: 'abcdefghijklmnopqrst',
      service: 'auth',
    })
    expect(containerIdentity('dokploy-traefik')).toBeNull()
    // A read copy of a database is not a project
    expect(containerIdentity('socket-copyabcdefghijklmnop-db')).toBeNull()
    expect(containerIdentity('someone-elses-postgres')).toBeNull()
  })

  it('reads the project from a gateway address', () => {
    expect(projectFromPath('/projects/abcdefghijklmnopqrst/auth/v1/token')).toBe(
      'abcdefghijklmnopqrst'
    )
    expect(projectFromPath('/rest/v1/todos')).toBeUndefined()
    const aliases = new Map([['my-shop', 'abcdefghijklmnopqrst']])
    expect(projectFromPath('/projects/my-shop/rest/v1/todos', aliases)).toBe('abcdefghijklmnopqrst')
    expect(projectFromPath('/projects/someone-else/rest/v1/todos', aliases)).toBeUndefined()
  })
})

describe('sinceAfter', () => {
  it('asks Docker for the lines after the last one taken, to the nanosecond', () => {
    expect(sinceAfter('2026-12-27T00:00:00.999999999Z')).toBe('1798329601.000000000')
    expect(sinceAfter('2026-12-27T00:00:00.5Z')).toBe('1798329600.500000001')
    expect(sinceAfter('2026-12-27T00:00:00Z')).toBe('1798329600.000000001')
  })
})

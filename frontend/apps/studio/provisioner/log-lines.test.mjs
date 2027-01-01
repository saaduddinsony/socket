import { describe, expect, it } from 'vitest'

import { sinceAfter } from './log-collector.mjs'
import {
  buildRecord,
  containerIdentity,
  DbStatementAssembler,
  knownSecretsPattern,
  LogStreamReader,
  normalizeLevel,
  projectFromPath,
  redact,
  redactSqlStatement,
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

describe('redactSqlStatement', () => {
  const S = 'topsecretvalue'
  it.each([
    ["a single-quoted password", `ALTER ROLE app PASSWORD '${S}'`],
    ["a double-quoted value", `ALTER ROLE app PASSWORD "${S}"`],
    ["a dollar-quoted password", `ALTER ROLE app PASSWORD $$${S}$$`],
    ["a tagged dollar-quoted password", `ALTER ROLE app PASSWORD $pw$${S}$pw$`],
    ["a dollar body that holds $$", `ALTER ROLE app PASSWORD $a$xx$$${S}$a$`],
    ["an escape-string password", `ALTER ROLE app PASSWORD E'x\\'${S}'`],
    ["a comment between keyword and value", `ALTER ROLE app PASSWORD /* set it */ '${S}'`],
    ["a connection string with doubled quotes", `CREATE SUBSCRIPTION s CONNECTION 'password=''${S}''' PUBLICATION p`],
    ["a connection string with a backslash quote", `CREATE SUBSCRIPTION s CONNECTION 'password=\\'${S}\\'' PUBLICATION p`],
    ["a connection string with spaces around =", `CREATE SUBSCRIPTION s CONNECTION 'host=h password = ${S} db=d'`],
    ["create_secret by named argument", `SELECT vault.create_secret(new_secret := '${S}')`],
    ["create_secret by => argument", `SELECT vault.create_secret(secret => '${S}')`],
    ["update_secret by position", `SELECT vault.update_secret('id', '${S}')`],
    ["crypt of a value", `SELECT crypt('${S}', gen_salt('bf'))`],
    ["an insert into vault.secrets", `INSERT INTO vault.secrets (secret) VALUES ('${S}')`],
    ["a set of a jwt secret", `SET app.settings.jwt_secret = '${S}'`],
    ["set_config of a secret name", `SELECT set_config('app.settings.jwt_secret', '${S}', false)`],
    ["a user mapping option", `CREATE USER MAPPING FOR u SERVER s OPTIONS (password '${S}')`],
    ["a server option", `ALTER SERVER s OPTIONS (SET password '${S}')`],
    ["a value cut off before it closed", `ALTER ROLE app PASSWORD '${S}`],
    ["a quoted column name", `INSERT INTO t ("password") VALUES ('${S}')`],
    ["a quoted setting name on update", `UPDATE auth.cfg SET "client_secret" = '${S}'`],
    ["a header name inside a literal", `SELECT jsonb_build_object('Authorization', '${S}')`],
    ["a crypt call trailed by a comment", `SELECT crypt('${S}', gen_salt('bf')) -- don't`],
    ["a value trailed by a prose apostrophe comment", `ALTER ROLE app PASSWORD '${S}' -- the user's role`],
  ])('takes the secret out of %s', (_label, sql) => {
    const out = redactSqlStatement(sql)
    expect(out).not.toContain(S)
    expect(out).toContain(REMOVED)
  })

  it.each([
    ["a plain select", `SELECT id, name FROM notes WHERE status = 'open'`],
    ["an ordinary insert", `INSERT INTO orders (sku, qty) VALUES ('widget', 5)`],
    ["a note that merely says the word secret", `UPDATE t SET note = 'my secret diary'`],
  ])('leaves %s as it was', (_label, sql) => {
    expect(redactSqlStatement(sql)).toBe(sql)
  })
})

describe('DbStatementAssembler', () => {
  const S = 'topsecretvalue'
  const PREFIX = '2026-12-27 00:00:00.123 UTC [123] '
  const run = (lines) => {
    const assembler = new DbStatementAssembler()
    const out = []
    for (const line of lines) for (const e of assembler.push({ line, time: 't', stream: 'stdout' })) out.push(e.line)
    for (const e of assembler.flush()) out.push(e.line)
    return out.join('\n')
  }

  it.each([
    [
      'a statement whose keyword and value are on later lines',
      [`${PREFIX}LOG:  statement: ALTER ROLE app`, '\tPASSWORD', `\t'${S}'`, `${PREFIX}LOG:  duration: 2 ms`],
    ],
    [
      'a companion STATEMENT line that carries the keyword',
      [`${PREFIX}ERROR:  role exists`, `${PREFIX}STATEMENT:  ALTER ROLE app PASSWORD '${S}'`, `${PREFIX}LOG:  statement: SELECT 1`],
    ],
    [
      'a bound value on a companion DETAIL line',
      [`${PREFIX}LOG:  execute s: ALTER ROLE app PASSWORD $1`, `${PREFIX}DETAIL:  parameters: $1 = '${S}'`],
    ],
    [
      'a value with a newline inside it (Postgres tab-indents the continuation)',
      [`${PREFIX}LOG:  statement: ALTER ROLE app PASSWORD 'aa`, `\tbb${S}`, "\tcc'", `${PREFIX}LOG:  x`],
    ],
  ])('takes the secret out of %s', (_label, lines) => {
    expect(run(lines)).not.toContain(S)
  })

  it('leaves an ordinary multi-line statement as it was', () => {
    const out = run([`${PREFIX}LOG:  statement: SELECT id`, '\tFROM notes', "\tWHERE status = 'open'", `${PREFIX}LOG:  dur`])
    expect(out).toContain("WHERE status = 'open'")
  })

  it('cleans two secret statements that follow each other', () => {
    const out = run([`${PREFIX}LOG:  statement: ALTER ROLE a PASSWORD '${S}1'`, `${PREFIX}LOG:  statement: ALTER ROLE b PASSWORD '${S}2'`])
    expect(out).not.toContain(S)
  })

  it('is not fooled by a prose apostrophe in the message above a secret statement', () => {
    const out = run([
      `${PREFIX}ERROR:  the user's role is locked`,
      `${PREFIX}STATEMENT:  ALTER ROLE x PASSWORD '${S}' -- don't`,
      `${PREFIX}LOG:  statement: SELECT 1`,
    ])
    expect(out).not.toContain(S)
    expect(out).toContain("the user's role is locked")
  })

  it('takes out the rest of a secret statement cut off at the line limit', () => {
    const assembler = new DbStatementAssembler({ maxLines: 4 })
    const lines = [`${PREFIX}LOG:  statement: DO $z$ BEGIN PERFORM set_config('x.password', 'a', false);`]
    for (let i = 0; i < 12; i++) lines.push(`\tPERFORM foo('${S}${i}');`)
    lines.push('\tEND $z$;')
    lines.push(`${PREFIX}LOG:  statement: SELECT 1`)
    const out = []
    for (const line of lines) for (const e of assembler.push({ line, time: 't', stream: 'stdout' })) out.push(e.line)
    for (const e of assembler.flush()) out.push(e.line)
    expect(out.join('\n')).not.toContain(S)
  })

  it.each([
    [
      'bound parameters on a DETAIL line (Postgres 16+ capitalises Parameters)',
      [`${PREFIX}LOG:  execute s: update t set password=$1`, `${PREFIX}DETAIL:  Parameters: $1 = '${S}'`],
    ],
    [
      'a slow-query bind line and its parameters',
      [`${PREFIX}LOG:  duration: 3.2 ms  bind <unnamed>: update t set password=$1`, `${PREFIX}DETAIL:  Parameters: $1 = '${S}'`],
    ],
    [
      'an auto_explain plan that prints the query text and filters',
      [`${PREFIX}LOG:  duration: 3.2 ms  plan:`, `\tQuery Text: update t set password = '${S}'`, `\tFilter: (password = '${S}'::text)`, `${PREFIX}LOG:  x`],
    ],
    [
      'a syntax error where the value stands unquoted in the statement',
      [`${PREFIX}ERROR:  syntax error at or near "${S}"`, `${PREFIX}STATEMENT:  ALTER ROLE x PASSWORD ${S}`],
    ],
    [
      'a bad value quoted in an error message',
      [`${PREFIX}ERROR:  invalid input syntax for type json: "${S}"`, `${PREFIX}STATEMENT:  SELECT set_config('app.jwt_secret', '${S}', false)`],
    ],
    [
      'a unique-violation detail that names a secret column',
      [`${PREFIX}ERROR:  duplicate key value violates unique constraint`, `${PREFIX}DETAIL:  Key (api_key)=(${S}) already exists.`, `${PREFIX}STATEMENT:  INSERT INTO t (api_key) VALUES ('${S}')`],
    ],
    [
      'a failing row for a statement that names a secret',
      [`${PREFIX}ERROR:  duplicate key`, `${PREFIX}DETAIL:  Failing row contains (1, ${S}).`, `${PREFIX}STATEMENT:  INSERT INTO t (password) VALUES ('${S}')`],
    ],
    [
      'a prepared statement whose SQL is restated on a DETAIL prepare line',
      [`${PREFIX}LOG:  statement: EXECUTE p('${S}')`, `${PREFIX}DETAIL:  prepare: PREPARE p AS update t set password=$1`],
    ],
    [
      'an expression index in a Key detail',
      [`${PREFIX}ERROR:  duplicate key`, `${PREFIX}DETAIL:  Key (lower(token), org)=(${S}, 1) already exists.`, `${PREFIX}STATEMENT:  INSERT INTO t (token, org) VALUES ('${S}', 1)`],
    ],
    [
      'a function named in a CONTEXT line',
      [`${PREFIX}ERROR:  boom`, `${PREFIX}CONTEXT:  PL/pgSQL function set_password(text) line 3 at SQL statement "select foo('${S}')"`],
    ],
  ])('takes the secret out of %s', (_label, lines) => {
    expect(run(lines)).not.toContain(S)
  })

  it('leaves a failing row as it is when the statement names no secret', () => {
    const out = run([
      `${PREFIX}ERROR:  null value violates not-null constraint`,
      `${PREFIX}DETAIL:  Failing row contains (1, diary KEEPME).`,
      `${PREFIX}STATEMENT:  INSERT INTO notes (id, body) VALUES (1, 'diary KEEPME')`,
    ])
    expect(out).toContain('KEEPME')
  })

  it.each([
    [
      'a secret-qualified key column',
      [`${PREFIX}LOG:  statement: UPDATE t SET encryption_key = '${S}'`],
    ],
  ])('takes the secret out of %s', (_label, lines) => {
    expect(run(lines)).not.toContain(S)
  })

  // Ordinary errors must read the same word for word: the bare word "key", a
  // constraint or index name ending in _key, and a user name in a message are not
  // secrets, and a group with no SQL part and no secret key-column is left alone.
  it.each([
    [
      'a foreign-key violation with its constraint name and detail',
      [
        `${PREFIX}ERROR:  insert or update on table "orders" violates foreign key constraint "o_fk"`,
        `${PREFIX}DETAIL:  Key (owner_id)=(7) is not present in table "users".`,
        `${PREFIX}STATEMENT:  INSERT INTO orders (owner_id) VALUES (7)`,
      ],
    ],
    [
      'a unique violation whose index name ends in _key',
      [
        `${PREFIX}ERROR:  duplicate key value violates unique constraint "users_email_key"`,
        `${PREFIX}DETAIL:  Key (email)=(a@b.com) already exists.`,
        `${PREFIX}STATEMENT:  INSERT INTO users (email) VALUES ('a@b.com')`,
      ],
    ],
    ['a create table with a primary key and a default', [`${PREFIX}LOG:  statement: CREATE TABLE t (id serial PRIMARY KEY, status text DEFAULT 'active')`]],
    ['a failed login naming the user', [`${PREFIX}FATAL:  password authentication failed for user "bob"`]],
    ['a missing table', [`${PREFIX}ERROR:  relation "foo" does not exist`, `${PREFIX}STATEMENT:  SELECT * FROM foo`]],
    ['a missing column', [`${PREFIX}ERROR:  column "bar" does not exist`, `${PREFIX}STATEMENT:  SELECT bar FROM t`]],
    ['a not-null violation', [`${PREFIX}ERROR:  null value in column "x" violates not-null constraint`, `${PREFIX}DETAIL:  Failing row contains (1, null).`, `${PREFIX}STATEMENT:  INSERT INTO t (id) VALUES (1)`]],
    ['a deadlock', [`${PREFIX}ERROR:  deadlock detected`, `${PREFIX}DETAIL:  Process 123 waits for ShareLock on transaction 456.`]],
    ['a statement timeout', [`${PREFIX}ERROR:  canceling statement due to statement timeout`, `${PREFIX}STATEMENT:  SELECT pg_sleep(10)`]],
    ['a context naming an ordinary function', [`${PREFIX}ERROR:  division by zero`, `${PREFIX}CONTEXT:  PL/pgSQL function calc(int) line 2 during statement block`]],
  ])('leaves %s word for word', (_label, lines) => {
    expect(run(lines)).toBe(lines.join('\n'))
  })
})

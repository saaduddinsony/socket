import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  backupKeyId,
  decryptBuffer,
  encryptBuffer,
  encryptedSize,
  encryptStream,
  generateBackupKey,
  parseBackupKey,
} from './crypto.mjs'
import {
  advance,
  ANALYTICS_FILES,
  analyticsFolder,
  archiveScript,
  assertMoment,
  backupDirOf,
  backupParts,
  expiredBackups,
  extensionSchema,
  filterToc,
  fuzzyForGeocoder,
  fullCopyIsDue,
  ident,
  jobIsAlive,
  literal,
  missingRolesSql,
  namedRoles,
  offsiteFileKey,
  offsiteScope,
  parseBackupName,
  parseFullCopies,
  pickFullCopy,
  quietLibraries,
  rolesSql,
  setClause,
  settingsTime,
  sideDatabaseName,
  storageRootOf,
  storedFile,
  toBackupName,
  UNKNOWN_TO_OLDER_SERVERS,
  withOwners,
  walSettings,
  tailSql,
} from './lib.mjs'
import { assertS3Settings, createS3, encodePath, signRequest } from './s3.mjs'
import { backupJobName, buildBackupJob, checkBackupJobRequest } from './spec.mjs'

const MB = 1024 * 1024

async function streamEncrypt(key, plain, chunk = 70_000) {
  const stream = encryptStream(key)
  const out = []
  stream.on('data', (data) => out.push(data))
  const done = new Promise((resolve) => stream.on('end', resolve))
  for (let at = 0; at < plain.length; at += chunk) stream.write(plain.subarray(at, at + chunk))
  stream.end()
  await done
  return Buffer.concat(out)
}

describe('backup encryption', () => {
  const key = parseBackupKey(generateBackupKey())

  it.each([0, 1, MB - 1, MB, MB + 1, 3 * MB + 17])(
    'gives %i bytes back unchanged',
    async (size) => {
      const plain = crypto.randomBytes(size)
      const sealed = await streamEncrypt(key, plain)
      expect(sealed.length).toBe(encryptedSize(size))
      expect((await decryptBuffer(key, sealed)).equals(plain)).toBe(true)
      expect((await decryptBuffer(key, encryptBuffer(key, plain))).equals(plain)).toBe(true)
    }
  )

  it('does not contain the plain text', async () => {
    const plain = Buffer.from('a password nobody may read '.repeat(100))
    expect(encryptBuffer(key, plain).includes('password')).toBe(false)
  })

  it('refuses another key, and says so', async () => {
    const other = parseBackupKey(generateBackupKey())
    await expect(decryptBuffer(other, encryptBuffer(key, Buffer.from('x')))).rejects.toThrow(
      /key does not open/
    )
  })

  it('refuses a backup that was cut short, at any place', async () => {
    const sealed = encryptBuffer(key, crypto.randomBytes(2 * MB + 5))
    const frame = MB + 20
    for (const length of [10, 16, 16 + 100, 16 + frame, 16 + 2 * frame, sealed.length - 1]) {
      await expect(decryptBuffer(key, sealed.subarray(0, length))).rejects.toThrow()
    }
  })

  it('refuses a backup with one changed byte', async () => {
    const sealed = encryptBuffer(key, crypto.randomBytes(MB + 5))
    for (const at of [20, MB, sealed.length - 1]) {
      const changed = Buffer.from(sealed)
      changed[at] ^= 1
      await expect(decryptBuffer(key, changed)).rejects.toThrow()
    }
  })

  it('refuses frames in another order', async () => {
    const sealed = encryptBuffer(key, crypto.randomBytes(2 * MB))
    const frame = MB + 20
    const swapped = Buffer.concat([
      sealed.subarray(0, 16),
      sealed.subarray(16 + frame, 16 + 2 * frame),
      sealed.subarray(16, 16 + frame),
      sealed.subarray(16 + 2 * frame),
    ])
    await expect(decryptBuffer(key, swapped)).rejects.toThrow()
  })

  it('reads only keys of its own form', () => {
    expect(generateBackupKey()).toMatch(/^sbk1_[A-Za-z0-9_-]{43}$/)
    for (const bad of ['', 'sbk1_short', 'other_' + 'a'.repeat(43), generateBackupKey() + 'x']) {
      expect(() => parseBackupKey(bad)).toThrow(/not a Socket backup key/)
    }
    expect(backupKeyId(key)).toMatch(/^[a-f0-9]{12}$/)
    expect(backupKeyId(key)).not.toBe(backupKeyId(parseBackupKey(generateBackupKey())))
  })
})

describe('S3 requests', () => {
  it('signs like the example in the AWS documentation', () => {
    // "Example: GET Object" in "Signature Calculations for the Authorization Header"
    const headers = signRequest({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      headers: { range: 'bytes=0-9' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      settings: {
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
      now: new Date('2013-05-24T00:00:00Z'),
    })
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
    )
  })

  it('signs a list request like the example in the AWS documentation', () => {
    const headers = signRequest({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'),
      headers: {},
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      settings: {
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
      now: new Date('2013-05-24T00:00:00Z'),
    })
    expect(headers.authorization).toContain(
      'Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7'
    )
  })

  it('encodes object names the way S3 signs them', () => {
    expect(encodePath('a b/ü+c.txt')).toBe('a%20b/%C3%BC%2Bc.txt')
    expect(encodePath('a/b', false)).toBe('a%2Fb')
  })

  const good = {
    endpoint: 'https://s3.example.com/',
    bucket: 'my-backups',
    accessKeyId: 'key',
    secretAccessKey: 'secret',
  }

  it('tidies good settings', () => {
    expect(assertS3Settings({ ...good, prefix: '/socket/prod/' })).toEqual({
      endpoint: 'https://s3.example.com',
      bucket: 'my-backups',
      region: 'us-east-1',
      prefix: 'socket/prod',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      pathStyle: true,
    })
  })

  it.each([
    [{ endpoint: 'ftp://x' }, /endpoint/],
    [{ endpoint: 'not an address' }, /endpoint/],
    [{ endpoint: 'https://user:pass@s3.example.com' }, /endpoint/],
    [{ bucket: 'a' }, /bucket/],
    [{ bucket: 'has space' }, /bucket/],
    [{ prefix: 'a b' }, /folder/],
    [{ prefix: '../up' }, /folder/],
    [{ prefix: 'a//b' }, /folder/],
    [{ accessKeyId: '' }, /access key ID/],
    [{ secretAccessKey: '' }, /secret access key/],
  ])('refuses %o', (change, message) => {
    expect(() => assertS3Settings({ ...good, ...change })).toThrow(message)
  })

  it('uploads a large stream in parts and removes the pieces when one fails', async () => {
    const calls = []
    let failPart = false
    const fetchImpl = async (url, init) => {
      const query = url.searchParams
      calls.push(`${init.method} ${[...query.keys()].join(',')}`)
      if (init.method === 'POST' && query.has('uploads')) {
        return new Response('<r><UploadId>up1</UploadId></r>')
      }
      if (init.method === 'PUT' && query.has('partNumber')) {
        if (failPart && query.get('partNumber') === '2')
          return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 })
        return new Response('', { headers: { etag: `"e${query.get('partNumber')}"` } })
      }
      if (init.method === 'POST' && query.has('uploadId')) {
        expect(init.body.toString()).toContain('<PartNumber>3</PartNumber><ETag>"e3"</ETag>')
        return new Response('<CompleteMultipartUploadResult/>')
      }
      return new Response('', { status: init.method === 'DELETE' ? 204 : 200 })
    }
    const s3 = createS3(good, { fetchImpl })
    const stream = async function* () {
      for (let i = 0; i < 5; i++) yield Buffer.alloc(8 * MB)
    }
    expect(await s3.upload('big', stream())).toBe(40 * MB)
    expect(calls).toEqual([
      'POST uploads',
      'PUT partNumber,uploadId',
      'PUT partNumber,uploadId',
      'PUT partNumber,uploadId',
      'POST uploadId',
    ])

    calls.length = 0
    failPart = true
    await expect(s3.upload('big', stream())).rejects.toThrow(/403 AccessDenied/)
    expect(calls.at(-1)).toBe('DELETE uploadId')
  }, 60_000)

  it('puts a small stream in one request', async () => {
    const calls = []
    const s3 = createS3(
      { ...good, prefix: 'p' },
      {
        fetchImpl: async (url, init) => {
          calls.push(`${init.method} ${url.pathname}`)
          return new Response('')
        },
      }
    )
    await s3.upload('a/b.txt', [Buffer.from('small')])
    expect(calls).toEqual(['PUT /my-backups/p/a/b.txt'])
  })
})

describe('backup names and folders', () => {
  const now = new Date('2026-12-26T12:00:00.000Z')

  it('reads back the names it writes', () => {
    const name = toBackupName(now, 'manual')
    expect(name).toBe('socket-20261226T120000Z-manual.dump')
    expect(parseBackupName(name)).toEqual({ kind: 'manual', createdAt: now.toISOString() })
    expect(backupParts(name)).toEqual({
      dump: name,
      manifest: 'socket-20261226T120000Z-manual.json',
      files: 'socket-20261226T120000Z-manual.files',
    })
  })

  it.each(['../../etc/passwd', 'socket-20261226T120000Z-manual.dump.partial', 'other.dump', ''])(
    'refuses %s',
    (name) => {
      expect(parseBackupName(name)).toBeNull()
      expect(() => backupParts(name)).toThrow()
    }
  )

  it('keeps each project in a folder of its own', () => {
    expect(backupDirOf('default')).toBe('')
    expect(backupDirOf('abcdefghij')).toBe('projects/abcdefghij')
    expect(offsiteScope('default')).toBe('default')
    expect(offsiteScope('abcdefghij')).toBe('projects/abcdefghij')
    for (const bad of ['../x', 'A', 'a/b', '']) expect(() => backupDirOf(bad)).toThrow()
  })

  it('names files off the server without giving their names away', () => {
    const key = offsiteFileKey('default', 'docs/passport.pdf/1')
    expect(key).toMatch(/^default\/files\/[a-f0-9]{64}$/)
    expect(key).not.toContain('passport')
    expect(offsiteFileKey('default', 'docs/passport.pdf/2')).not.toBe(key)
  })

  const backup = (daysAgo, kind = 'scheduled') => {
    const date = new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000)
    return { name: toBackupName(date, kind), kind, createdAt: date.toISOString() }
  }

  it('lets scheduled backups expire, oldest first, and never the only one', () => {
    const backups = [backup(1), backup(8), backup(9), backup(30, 'manual')]
    expect(expiredBackups(backups, 7, now)).toEqual([backups[2], backups[1]])
    expect(expiredBackups([backup(100)], 7, now)).toEqual([])
  })

  it('makes database names that PostgreSQL accepts', () => {
    const name = sideDatabaseName('postgres', 'before', now)
    expect(name).toBe('postgres_before_20261226_120000')
    expect(sideDatabaseName('x'.repeat(63), 'restoring', now).length).toBeLessThanOrEqual(63)
    expect(ident('a"b')).toBe('"a""b"')
    expect(literal("a'b")).toBe("'a''b'")
  })
})

describe('files in a backup', () => {
  const table = '0b6f2c1e-0000-4000-8000-000000000001/0b6f2c1e-0000-4000-8000-000000000002'

  it('finds uploads and the files of analytics tables, each in its own folder', () => {
    expect(storedFile('/storage', 'stub/stub', 'photos/cat.png/v1')).toBe(
      '/storage/stub/stub/photos/cat.png/v1'
    )
    expect(storedFile('/storage', 'stub/stub', `${ANALYTICS_FILES}/${table}/data/a.parquet`)).toBe(
      `/storage/warehouse--table-s3/${table}/data/a.parquet`
    )
  })

  it('never mistakes an upload for a file of a table: Storage takes no # in a bucket name', () => {
    expect(ANALYTICS_FILES).toMatch(/^#/)
    expect(storedFile('/s', 'stub/stub', `${ANALYTICS_FILES}s/a`)).toBe(
      `/s/stub/stub/${ANALYTICS_FILES}s/a`
    )
  })

  it('takes the folder of a table from its location, and nothing else', () => {
    expect(analyticsFolder(`s3://warehouse--table-s3/${table}`)).toBe(`${ANALYTICS_FILES}/${table}`)
    for (const other of [
      `s3://other/${table}`,
      's3://warehouse--table-s3/../../etc',
      `s3://warehouse--table-s3/${table}/..`,
      '',
      null,
    ]) {
      expect(analyticsFolder(other)).toBeNull()
    }
  })
})

describe('reading a backup for a restore', () => {
  it('finds the uploaded files of a container that also has a volume with settings', () => {
    const Mounts = [
      { Type: 'volume', Destination: '/etc/socket-config' },
      { Type: 'volume', Destination: '/var/lib/storage' },
    ]
    expect(storageRootOf({ Config: { Env: ['A=b'] }, Mounts })).toBe('/var/lib/storage')
    expect(
      storageRootOf({ Config: { Env: ['FILE_STORAGE_BACKEND_PATH=/data/files'] }, Mounts })
    ).toBe('/data/files')
  })

  const toc = [
    ';',
    '; Archive created at 2026-12-26',
    '10; 2615 2200 SCHEMA - public pg_database_owner',
    '11; 3079 16389 EXTENSION - pg_graphql ',
    '12; 1255 16500 FUNCTION graphql_public graphql(text, text, jsonb, jsonb) supabase_admin',
    '13; 0 0 ACL graphql_public FUNCTION graphql("operationName" text) supabase_admin',
    '14; 1259 17000 TABLE public notes postgres',
  ].join('\n')

  it('leaves out what a fresh database has or makes itself', () => {
    const result = filterToc(toc)
    expect(result.toc).toContain('TABLE public notes')
    expect(result.toc).toContain('EXTENSION - pg_graphql')
    expect(result.toc).not.toContain('graphql_public')
    expect(result.toc).not.toContain('SCHEMA - public')
    expect(result.hasGraphql).toBe(true)
    expect(result.entries).toBe(2)
    expect(result.late).toBeNull()
  })

  it('keeps scheduled jobs for when the database has its own name', () => {
    const cron = [
      '20; 3079 19549 EXTENSION - pg_cron ',
      '21; 0 0 COMMENT - EXTENSION pg_cron ',
      '22; 0 0 ACL - SCHEMA cron supabase_admin',
      '23; 0 0 ACL cron FUNCTION schedule(schedule text, command text) supabase_admin',
      '24; 0 19552 TABLE DATA cron job supabase_admin',
      '25; 0 0 SEQUENCE SET cron jobid_seq supabase_admin',
      '26; 826 19599 DEFAULT ACL cron DEFAULT PRIVILEGES FOR TABLES supabase_admin',
    ]
    const early = [
      '27; 1255 16560 FUNCTION extensions grant_pg_cron_access() supabase_admin',
      '29; 0 0 TABLE DATA public cron postgres',
    ]
    const image = '28; 3466 18030 EVENT TRIGGER - issue_pg_cron_access supabase_admin'
    const owned = '30; 3466 18031 EVENT TRIGGER - watch postgres'
    const result = filterToc([toc, ...cron, ...early, image, owned].join('\n'))
    expect(result.late.trim().split('\n')).toEqual(cron)
    for (const line of early) expect(result.toc).toContain(line)
    // Extensions made at the end rely on the triggers of the database image
    expect(result.toc).toContain(image)
    expect(result.toc).not.toContain(owned)
    expect(result.owned).toBe(`${owned}\n`)
    expect(result.entries).toBe(6)
  })

  it('lets the owner of a project keep event triggers and publications', () => {
    const sql = withOwners(
      [
        'CREATE EVENT TRIGGER watch ON ddl_command_end',
        '   EXECUTE FUNCTION public.watch();',
        '',
        'ALTER EVENT TRIGGER watch ENABLE ALWAYS;',
        'ALTER EVENT TRIGGER watch OWNER TO postgres;',
        'CREATE EVENT TRIGGER own ON sql_drop',
        '   EXECUTE FUNCTION extensions.own();',
        'ALTER EVENT TRIGGER own OWNER TO supabase_admin;',
        `ALTER PUBLICATION "My list" OWNER TO "it's";`,
      ].join('\n')
    )
    expect(sql.split('\n').slice(0, 9)).toEqual([
      'SET ROLE postgres;',
      'CREATE EVENT TRIGGER watch ON ddl_command_end',
      '   EXECUTE FUNCTION public.watch();',
      '',
      'ALTER EVENT TRIGGER watch ENABLE ALWAYS;',
      'RESET ROLE;',
      'CREATE EVENT TRIGGER own ON sql_drop',
      '   EXECUTE FUNCTION extensions.own();',
      'ALTER EVENT TRIGGER own OWNER TO supabase_admin;',
    ])
    expect(sql).toContain(`pubname = (pg_catalog.parse_ident('"My list"'))[1]`)
    expect(sql).toContain(`owner pg_catalog.oid := '"it''s"'::pg_catalog.regrole`)
    expect(sql).not.toMatch(/superuser/i)
  })

  it('gives apps the right to use GraphQL again, and then repeats what was changed of it', async () => {
    const grant = 'grant usage on schema graphql_public to anon, authenticated, service_role'
    const tail = (toc) =>
      tailSql(filterToc(toc), { script: '', entries: async (lines) => `-- rights of ${lines}` })
    expect(await tail(toc)).toContain(grant)
    expect(await tail(toc)).not.toContain('-- rights of')
    const entry = '4500; 0 0 ACL - SCHEMA graphql_public supabase_admin'
    const sql = await tail(`${toc}\n${entry}`)
    expect(sql.indexOf(grant)).toBeGreaterThan(sql.indexOf('create extension pg_graphql'))
    expect(sql.indexOf(`-- rights of ${entry}`)).toBeGreaterThan(sql.indexOf(grant))
  })

  it('drops statements that PostgreSQL 15 does not know', () => {
    expect(UNKNOWN_TO_OLDER_SERVERS.test('SET transaction_timeout = 0;')).toBe(true)
    expect(UNKNOWN_TO_OLDER_SERVERS.test('\\restrict abc')).toBe(true)
    expect(UNKNOWN_TO_OLDER_SERVERS.test('\\unrestrict abc')).toBe(true)
    expect(UNKNOWN_TO_OLDER_SERVERS.test('SET statement_timeout = 0;')).toBe(false)
  })
})

describe('job status', () => {
  it('moves one step on and leaves the others', () => {
    const steps = [
      { key: 'a', state: 'waiting' },
      { key: 'b', state: 'waiting' },
    ]
    expect(advance(steps, 'b', { state: 'running' })).toEqual([
      { key: 'a', state: 'waiting' },
      { key: 'b', state: 'running' },
    ])
  })

  it('stops calling a job running when its worker went silent', () => {
    const now = new Date('2026-12-26T12:00:00Z')
    const job = (secondsAgo, state = 'running') => ({
      state,
      startedAt: '2026-12-26T11:00:00Z',
      updatedAt: new Date(now.getTime() - secondsAgo * 1000).toISOString(),
    })
    expect(jobIsAlive(job(5), now)).toBe(true)
    expect(jobIsAlive(job(200), now)).toBe(false)
    expect(jobIsAlive(job(5, 'done'), now)).toBe(false)
    expect(jobIsAlive(null, now)).toBe(false)
  })
})

describe('the backup worker container', () => {
  const env = (map) => Object.entries(map).map(([key, value]) => `${key}=${value}`)
  const volume = (Name, Destination) => ({ Type: 'volume', Name, Destination })
  const self = {
    Image: 'sha256:studio',
    HostConfig: { Binds: ['/run/user/1000/docker.sock:/var/run/docker.sock'] },
  }
  const studio = {
    Config: {
      Env: env({
        SOCKET_BACKUP_DIR: '/app/backups',
        SOCKET_BACKUP_RETENTION_DAYS: '14',
        SOCKET_VERSION: '1.2.3',
        DASHBOARD_PASSWORD: 'not for the worker',
      }),
    },
    Mounts: [
      volume('app_db-backups', '/app/backups'),
      volume('app_auth-config', '/app/auth-config'),
    ],
  }
  const stack = (name, password) => ({
    db: {
      Name: `/${name}-db`,
      Config: { Env: env({ POSTGRES_PASSWORD: password, POSTGRES_DB: 'postgres' }) },
      Mounts: [
        volume(`${name}-db-config`, '/etc/postgresql-custom'),
        volume(`${name}-db-data`, '/var/lib/postgresql/data'),
      ],
    },
    storage: {
      Config: {
        Env: env({
          ANON_KEY: 'anon',
          SERVICE_KEY: 'service',
          AUTH_JWT_SECRET: 'jwt',
          TENANT_ID: 'stub',
          GLOBAL_S3_BUCKET: 'stub',
        }),
      },
      Mounts: [volume(`${name}-storage`, '/var/lib/storage')],
    },
  })
  const build = (request, source = null) =>
    buildBackupJob({
      job: checkBackupJobRequest(request),
      prefix: 'default-',
      self,
      studio,
      target: stack(
        request.ref === 'default' || !request.ref ? 'default' : `socket-${request.ref}`,
        'pw-target'
      ),
      source,
      network: 'default-network',
    })

  it('takes only known jobs, projects and backup names', () => {
    expect(checkBackupJobRequest({ type: 'backup' })).toMatchObject({
      ref: 'default',
      kind: 'manual',
      usesDocker: false,
    })
    expect(checkBackupJobRequest({ type: 'backup', kind: 'scheduled' }).kind).toBe('scheduled')
    expect(checkBackupJobRequest({ type: 'undo', ref: 'abcdefgh' })).toMatchObject({
      ref: 'abcdefgh',
      usesDocker: true,
    })
    for (const bad of [
      { type: 'shell' },
      { type: 'backup', ref: '../x' },
      { type: 'backup', ref: 'default; rm -rf /' },
      { type: 'restore', backup: '../../etc/passwd' },
      { type: 'restore', backup: 'socket-20261226T120000Z-manual.dump', fromRef: 'a b' },
      { type: 'delete' },
    ]) {
      expect(() => checkBackupJobRequest(bad)).toThrow()
    }
    // What a caller sends beyond that is not carried along
    expect(checkBackupJobRequest({ type: 'backup', image: 'evil', Cmd: ['sh'] })).toEqual({
      type: 'backup',
      ref: 'default',
      usesDocker: false,
      quiet: false,
      kind: 'manual',
    })
  })

  it('gives a backup the volumes of its project and no way to Docker', () => {
    const body = build({ type: 'backup', ref: 'default' })
    expect(body.Image).toBe('sha256:studio')
    expect(body.Cmd).toEqual(['apps/studio/provisioner/backup/job.mjs'])
    expect(body.HostConfig.Binds).toEqual([
      'app_db-backups:/backups',
      'default-storage:/storage',
      'default-db-config:/db-config:ro',
      'app_auth-config:/auth-config:ro',
    ])
    expect(body.HostConfig.CapDrop).toEqual(['ALL'])
    expect(body.HostConfig.ReadonlyRootfs).toBe(true)
    expect(body.HostConfig.RestartPolicy).toEqual({ Name: 'no' })
    expect(body.Env).toContain('PGHOST=default-db')
    expect(body.Env).toContain('PGPASSWORD=pw-target')
    expect(body.Env).toContain('SOCKET_BACKUP_RETENTION_DAYS=14')
    expect(body.Env).toContain('SOCKET_VERSION=1.2.3')
    expect(body.Env.join('\n')).not.toContain('DASHBOARD_PASSWORD')
    expect(backupJobName('default-', 'default')).toBe('default-backup-job-default')
  })

  it('can see whether the files are in an S3 bucket, and cannot change that', () => {
    const target = stack('default', 'pw')
    target.storage.Mounts.unshift(volume('default-service-config', '/etc/socket-config'))
    const body = buildBackupJob({
      job: checkBackupJobRequest({
        type: 'restore',
        backup: 'socket-20261226T120000Z-manual.dump',
      }),
      prefix: 'default-',
      self,
      studio,
      target,
      source: null,
      network: 'default-network',
    })
    expect(body.HostConfig.Binds).toContain('default-service-config:/service-config:ro')
    expect(body.HostConfig.Binds).toContain('default-storage:/storage')
  })

  it('gives a restore Docker, where the helper has it, and the folders it writes', () => {
    const body = build({
      type: 'restore',
      ref: 'default',
      backup: 'socket-20261226T120000Z-manual.dump',
    })
    expect(body.HostConfig.Binds).toContain('/run/user/1000/docker.sock:/var/run/docker.sock')
    expect(body.HostConfig.Binds).toContain('default-db-config:/db-config')
    expect(body.Env).toContain('SOCKET_JOB_BACKUP=socket-20261226T120000Z-manual.dump')
    expect(body.Env).toContain('SOCKET_JOB_SOURCE=local')
  })

  it('reads the files of another project without being able to change them', () => {
    const body = build(
      {
        type: 'restore',
        ref: 'newproject',
        fromRef: 'default',
        backup: 'socket-20261226T120000Z-manual.dump',
        source: 'offsite',
      },
      stack('default', 'pw-source')
    )
    expect(body.HostConfig.Binds).toContain('socket-newproject-storage:/storage')
    expect(body.HostConfig.Binds).toContain('default-storage:/source-storage:ro')
    expect(body.Env).toContain('PGHOST=socket-newproject-db')
    expect(body.Env).toContain('SOCKET_JOB_FROM_REF=default')
    expect(body.Env).toContain('SOCKET_JOB_SOURCE=offsite')
    expect(body.Env.join('\n')).not.toContain('pw-source')
  })

  it('takes a copy only from a project of this server into a new one', () => {
    const copy = {
      type: 'restore',
      ref: 'newproject',
      fromRef: 'default',
      backup: 'socket-20261226T120000Z-manual.dump',
      copy: true,
      dropSchemas: ['project_old', 'ai', 'ai'],
    }
    expect(checkBackupJobRequest(copy)).toMatchObject({
      copy: true,
      source: 'local',
      dropSchemas: ['project_old', 'ai'],
    })
    for (const bad of [
      { ...copy, ref: 'default', fromRef: 'newproject' },
      { ...copy, fromRef: 'newproject' },
      { ...copy, source: 'offsite' },
      { ...copy, dropSchemas: ['auth'] },
      { ...copy, dropSchemas: ['public'] },
      { ...copy, dropSchemas: 'ai' },
      { ...copy, dropSchemas: [5] },
    ]) {
      expect(() => checkBackupJobRequest(bad)).toThrow()
    }
    const body = build(copy, stack('default', 'pw-source'))
    expect(body.HostConfig.Binds).toContain('default-db-config:/source-db-config:ro')
    expect(body.HostConfig.Binds).toContain('socket-newproject-db-config:/db-config')
    expect(body.Env).toContain('SOCKET_JOB_COPY=true')
    expect(body.Env).toContain('SOCKET_JOB_DROP_SCHEMAS=["project_old","ai"]')
    expect(body.Env.join('\n')).not.toContain('pw-source')
  })

  it('can keep a backup on this server', () => {
    expect(build({ type: 'backup', offsite: false }).Env).toContain('SOCKET_JOB_OFFSITE=off')
    expect(build({ type: 'backup' }).Env).not.toContain('SOCKET_JOB_OFFSITE=off')
  })

  it('lets the jobs that save changes reach the database container and its settings', () => {
    for (const type of ['pitr-on', 'pitr-off', 'pitr-tick']) {
      const body = build({ type, ref: 'default' })
      expect(body.HostConfig.Binds).toContain('/run/user/1000/docker.sock:/var/run/docker.sock')
      expect(body.HostConfig.Binds).toContain('default-db-config:/db-config')
      expect(body.Env).toContain(`SOCKET_JOB_TYPE=${type}`)
    }
  })

  it('takes a moment in place of a backup name, and only a real one', () => {
    const job = checkBackupJobRequest({
      type: 'restore',
      ref: 'default',
      moment: '2020-05-01T10:20:30+02:00',
    })
    expect(job.moment).toBe('2020-05-01T08:20:30.000Z')
    expect(job.backup).toBeUndefined()
    expect(job.usesDocker).toBe(true)
    for (const moment of [
      'yesterday',
      '2020-05-01',
      "2020-05-01T10:20:30Z'; drop",
      '2999-01-01T00:00:00Z',
      5,
    ]) {
      expect(() => checkBackupJobRequest({ type: 'restore', moment })).toThrow()
    }
    const body = build({ type: 'restore', ref: 'default', moment: '2020-05-01T08:20:30Z' })
    expect(body.Env).toContain('SOCKET_JOB_MOMENT=2020-05-01T08:20:30.000Z')
    expect(body.Env.join('\n')).not.toContain('SOCKET_JOB_BACKUP=')
  })

  it('gives a moment of another project that project\u2019s database password', () => {
    const body = build(
      {
        type: 'restore',
        ref: 'abcdefghijklmnopqrst',
        fromRef: 'default',
        moment: '2020-05-01T08:20:30Z',
      },
      stack('default', 'pw-source')
    )
    expect(body.Env).toContain('PGPASSWORD=pw-target')
    expect(body.Env).toContain('SOCKET_JOB_SOURCE_PGPASSWORD=pw-source')
  })

  it('says what is missing on a server without the backups volume', () => {
    expect(() =>
      buildBackupJob({
        job: checkBackupJobRequest({ type: 'backup' }),
        prefix: 'default-',
        self,
        studio: { Config: { Env: [] }, Mounts: [] },
        target: stack('default', 'pw'),
        source: null,
        network: 'n',
      })
    ).toThrow(/backups volume/)
  })
})

describe('going back to a minute', () => {
  const copy = (name, finishedAt) => ({ name, startedAt: finishedAt, finishedAt, bytes: 1 })

  it('adds its lines to the database settings and leaves the rest', () => {
    const original = '# a comment\nhot_standby = off\n'
    const on = walSettings(original, true)
    expect(on).toContain('# a comment\nhot_standby = off\n')
    expect(on).toContain('archive_mode = on')
    expect(on).toContain("/etc/postgresql-custom/socket-wal/archive.sh %p'")
    // Written twice, it is there once
    expect(walSettings(on, true)).toBe(on)
    const off = walSettings(on, false)
    expect(off).toContain('# a comment\nhot_standby = off\n')
    expect(off).not.toContain('archive.sh')
    expect(off).toContain("archive_command = '/bin/true'")
    expect(off.match(/socket-pitr begin/g)).toHaveLength(1)
  })

  it('has a command that drops a piece when the space is used up, and never fails for that', () => {
    const script = archiveScript()
    const full = script.slice(script.indexOf('if [ "${used'), script.indexOf('fi\n'))
    expect(full).toContain('"$MAX_KB"')
    expect(full).toContain('"$MIN_FREE_KB"')
    expect(full).toContain('> "$D/gap"')
    expect(full).toContain('exit 0')
    // After a gap nothing is saved until the worker starts over
    expect(script).toContain('[ -f "$D/gap" ] && exit 0')
    expect(script.indexOf('[ -f "$D/gap" ] && exit 0')).toBeLessThan(script.indexOf('wal-push'))
  })

  it('reads the list of full copies whatever is printed around it', () => {
    const output = [
      'INFO: 2026/12/27 01:14:16.927187 List backups from storages: [default]',
      JSON.stringify([
        {
          backup_name: 'base_00000001000000000000001B',
          start_time: '2026-12-27T01:14:14.4Z',
          finish_time: '2026-12-27T01:14:16.8Z',
          compressed_size: 7,
        },
        {
          backup_name: 'base_000000010000000000000003',
          start_time: '2026-12-26T01:00:00Z',
          finish_time: '2026-12-26T01:00:09Z',
          compressed_size: 5,
        },
        { backup_name: '../../etc', finish_time: '2026-12-26T01:00:09Z' },
      ]),
    ].join('\n')
    const copies = parseFullCopies(output)
    expect(copies.map((item) => item.name)).toEqual([
      'base_000000010000000000000003',
      'base_00000001000000000000001B',
    ])
    expect(parseFullCopies('ERROR: no backups found')).toEqual([])
    expect(parseFullCopies('[{ broken')).toEqual([])
  })

  it('rebuilds a moment from the last full copy that was finished by then', () => {
    const copies = [copy('a', '2026-01-01T00:00:00.000Z'), copy('b', '2026-01-02T00:00:00.000Z')]
    expect(pickFullCopy(copies, new Date('2026-01-01T12:00:00Z')).name).toBe('a')
    expect(pickFullCopy(copies, new Date('2026-01-02T00:00:00Z')).name).toBe('b')
    expect(pickFullCopy(copies, new Date('2025-12-31T23:59:59Z'))).toBeNull()
  })

  it('accepts a full time with its zone and nothing else', () => {
    const now = new Date('2026-06-01T00:00:00Z')
    expect(assertMoment('2026-05-31T23:59:59.900Z', now).toISOString()).toBe(
      '2026-05-31T23:59:59.000Z'
    )
    expect(assertMoment('2026-05-31T10:00+06:00', now).toISOString()).toBe(
      '2026-05-31T04:00:00.000Z'
    )
    for (const bad of [
      '',
      'now',
      '2026-05-31 10:00:00',
      '2026-05-31T10:00:00',
      '2026-06-01T00:00:01Z',
      null,
    ]) {
      expect(() => assertMoment(bad, now), String(bad)).toThrow()
    }
    expect(settingsTime(new Date('2026-05-31T04:00:07Z'))).toBe('2026-05-31 04:00:07+00')
  })

  it('starts the copy of a moment without the libraries that act on the outside', () => {
    expect(quietLibraries('pg_stat_statements, pg_cron, pgsodium,pg_net')).toBe(
      'pg_stat_statements,pgsodium'
    )
    expect(quietLibraries('')).toBe('')
  })

  it('makes a full copy when there is none, after a gap, and once a day', () => {
    const now = new Date('2026-01-03T00:00:00Z')
    expect(fullCopyIsDue({ copies: [], gapAt: null, now })).toBe(true)
    expect(
      fullCopyIsDue({ copies: [copy('a', '2026-01-02T23:00:00.000Z')], gapAt: null, now })
    ).toBe(false)
    expect(
      fullCopyIsDue({
        copies: [copy('a', '2026-01-02T23:00:00.000Z')],
        gapAt: '2026-01-02T23:30:00Z',
        now,
      })
    ).toBe(true)
    expect(
      fullCopyIsDue({ copies: [copy('a', '2026-01-01T23:00:00.000Z')], gapAt: null, now })
    ).toBe(true)
  })

  it('lets the copy of a chosen moment expire like a scheduled backup', () => {
    const now = new Date('2026-01-20T00:00:00Z')
    const backups = [
      { name: 'new', kind: 'manual', createdAt: '2026-01-19T00:00:00.000Z' },
      { name: 'moment', kind: 'moment', createdAt: '2026-01-01T00:00:00.000Z' },
      { name: 'manual', kind: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
    ]
    expect(expiredBackups(backups, 7, now).map((item) => item.name)).toEqual(['moment'])
    expect(parseBackupName(toBackupName(now, 'moment')).kind).toBe('moment')
  })
})

describe('what a copy brings beside the data', () => {
  it('writes settings the way PostgreSQL keeps them', () => {
    expect(setClause('search_path="$user", public, extensions')).toBe(
      'set "search_path" = "$user", public, extensions'
    )
    expect(setClause('statement_timeout=3s')).toBe(`set "statement_timeout" = '3s'`)
    expect(setClause("app.name=it's=fine")).toBe(`set "app"."name" = 'it''s=fine'`)
    expect(setClause('app.empty=')).toBe(`set "app"."empty" = ''`)
  })

  it('makes only the roles that are missing, and never carries a key along', () => {
    const sql = rolesSql({
      database: 'postgres_restoring',
      known: ['anon', 'authenticator', 'postgres'],
      roles: [
        { name: 'anon', options: 'NOSUPERUSER NOLOGIN CONNECTION LIMIT -1' },
        { name: 'Report "x"', options: 'NOSUPERUSER LOGIN CONNECTION LIMIT 5' },
      ],
      members: [
        { role: 'anon', member: 'authenticator', admin: false },
        { role: 'anon', member: 'Report "x"', admin: true },
        { role: 'gone', member: 'Report "x"', admin: false },
      ],
      settings: [
        { role: 'anon', inDatabase: false, setting: 'statement_timeout=9s' },
        { role: 'anon', inDatabase: true, setting: 'work_mem=8MB' },
        { role: null, inDatabase: true, setting: 'app.shop=1' },
        { role: null, inDatabase: true, setting: 'app.settings.jwt_secret=other' },
        { role: 'authenticator', inDatabase: false, setting: 'pgrst.jwt_secret=other' },
        { role: 'gone', inDatabase: false, setting: 'work_mem=8MB' },
      ],
    }).split('\n')
    expect(sql).toEqual([
      'create role "Report ""x""" with NOSUPERUSER LOGIN CONNECTION LIMIT 5;',
      'grant "anon" to "Report ""x""" with admin option;',
      // Since Postgres 16 `postgres` manages only the roles it was given the right to
      `do $socket$ begin if current_setting('server_version_num')::int >= 160000 then execute 'grant "Report ""x""" to postgres with admin true, inherit false, set false'; end if; end $socket$;`,
      `alter role "anon" set "statement_timeout" = '9s';`,
      `alter role "anon" in database "postgres_restoring" set "work_mem" = '8MB';`,
      `alter database "postgres_restoring" set "app"."shop" = '1';`,
    ])
    const sneaky = [{ name: 'x', options: "LOGIN PASSWORD 'y'" }]
    expect(() => rolesSql({ database: 'd', known: [], members: [], roles: sneaky })).toThrow()
  })
})

describe('roles that a backup names', () => {
  const sql = `
ALTER TABLE public.orders OWNER TO shop;
GRANT SELECT,INSERT ON TABLE public.orders TO powabase_agent_0123456789abcdef0123456789abcdef;
GRANT ALL ON TABLE public.orders TO anon WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO PUBLIC;
REVOKE ALL ON FUNCTION public.f(a text) FROM old_tool;
SET SESSION AUTHORIZATION "My ""own"" role";
ALTER DEFAULT PRIVILEGES FOR ROLE maker IN SCHEMA public GRANT SELECT ON TABLES TO reader;
ALTER DEFAULT PRIVILEGES FOR ROLE maker IN SCHEMA public GRANT SELECT ON TABLES TO pg_monitor;
CREATE POLICY "TO all" ON public.orders FOR SELECT TO authenticated, "Staff" USING ((id > 0));
CREATE POLICY own ON public.orders TO writer;
COMMENT ON TABLE public.orders IS 'GRANT x TO nobody;';
CREATE FUNCTION public.say() RETURNS text LANGUAGE plpgsql AS $_$
begin
GRANT ALL ON TABLE public.orders TO nobody;
  return $q$it's$q$;
end $_$;
COMMENT ON FUNCTION public.say() IS 'don''t
ALTER TABLE public.orders OWNER TO nobody;
';
-- It's a comment
ALTER TABLE public."it's" OWNER TO shop;
`

  it('are all found once, without those of PostgreSQL', () => {
    expect(namedRoles(sql)).toEqual(
      [
        'My "own" role', 'Staff', 'anon', 'authenticated', 'maker', 'old_tool',
        'powabase_agent_0123456789abcdef0123456789abcdef', 'reader', 'shop', 'writer',
      ].sort()
    )
  })

  it('are made where they are missing, and cannot sign in', () => {
    const made = missingRolesSql(['shop', "it's"])
    expect(made).toContain("array['shop', 'it''s']")
    expect(made).toContain("format('create role %I nologin', missing)")
    expect(missingRolesSql([])).toBe('')
  })
})

describe('the geocoder of PostGIS', () => {
  const fuzzy = '4; 3079 17011 EXTENSION - fuzzystrmatch '
  const tiger = '5; 3079 17012 EXTENSION - postgis_tiger_geocoder '

  it('is found with the extension it needs', () => {
    expect(fuzzyForGeocoder([';', fuzzy, tiger].join('\n'))).toBe(fuzzy)
    expect(fuzzyForGeocoder([fuzzy, '6; 3079 17013 EXTENSION - postgis '].join('\n'))).toBeFalsy()
    // A comment on it is not the extension
    expect(fuzzyForGeocoder([fuzzy, '7; 0 0 COMMENT - EXTENSION postgis_tiger_geocoder '].join('\n'))).toBeFalsy()
  })

  it('takes the schema from the backup, and only a plain name', () => {
    const made = (schema) =>
      `SET row_security = off;\n\nCREATE EXTENSION IF NOT EXISTS fuzzystrmatch WITH SCHEMA ${schema};\n`
    expect(extensionSchema(made('extensions'))).toBe('extensions')
    expect(extensionSchema(made('"my -c role=x"'))).toBeUndefined()
    expect(extensionSchema('')).toBeUndefined()
  })
})

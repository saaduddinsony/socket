import { describe, expect, it } from 'vitest'

import {
  eachPermission,
  filterToc,
  rolesSql,
  tailSql,
  UNKNOWN_TO_OLDER_SERVERS,
  whyNotHere,
} from './lib.mjs'
import { dropLines } from './lines.mjs'
import {
  availableMemory,
  keptSettings,
  missingFrom,
  MOVE_JOBS,
  neededBytes,
  RESUMES,
  reservedRoles,
  rowsQuery,
  sameDatabaseSql,
  sameRolesSql,
  stopSeconds,
} from './moves.mjs'
import { buildBackupJob, checkBackupJobRequest } from './spec.mjs'

const GB = 1024 ** 3

describe('the logins of the old database on the new one', () => {
  const input = {
    roles: [
      {
        name: 'postgres',
        options: 'LOGIN CREATEROLE NOSUPERUSER',
        password: 'SCRAM$a',
        until: null,
      },
      {
        name: "shop's app",
        options: 'LOGIN CONNECTION LIMIT 5',
        password: "it's",
        until: '2030-01-01',
      },
      { name: 'reader', options: 'NOLOGIN', password: null, until: null },
    ],
    members: [
      { role: 'reader', member: "shop's app", admin: false },
      { role: 'reader', member: 'postgres', admin: true },
      { role: 'pg_monitor', member: 'postgres', admin: false },
      { role: 'gone', member: 'reader', admin: false },
    ],
    settings: [
      { role: 'reader', setting: 'statement_timeout=5s' },
      { role: 'postgres', setting: 'session_preload_libraries=supautils' },
      { role: 'gone', setting: 'work_mem=1MB' },
    ],
    known: ['postgres', 'pg_monitor'],
    knownMembers: [{ role: 'pg_monitor', member: 'postgres' }],
  }

  it('keeps passwords, limits and memberships, and makes only what is missing', () => {
    const sql = sameRolesSql(input)
    expect(sql).not.toContain('create role "postgres"')
    expect(sql).toContain(`create role "shop's app";`)
    expect(sql).toContain(`CONNECTION LIMIT 5 password 'it''s' valid until '2030-01-01';`)
    expect(sql).toContain(`alter role "reader" with NOLOGIN password null;`)
    expect(sql).toContain(`grant "reader" to "shop's app";`)
    expect(sql).not.toContain('"pg_monitor"')
    expect(sql).not.toContain('"gone"')
    expect(sql).toContain(`alter role "reader" set "statement_timeout" = '5s';`)
    expect(sql).not.toContain('supautils')
  })

  it('lets postgres go on managing the roles it could change before', () => {
    const sql = sameRolesSql(input)
    expect(sql).toContain(
      `grant "shop's app" to postgres with admin true, inherit false, set false;`
    )
    expect(sql).toContain('grant "reader" to postgres with admin option;')
  })

  it('refuses options that are not options', () => {
    expect(() =>
      sameRolesSql({
        ...input,
        roles: [
          {
            name: 'x',
            options: 'LOGIN; drop table a',
            password: null,
            until: null,
          },
        ],
      })
    ).toThrow('Not role options')
  })

  it('does not give postgres a role that is a member of postgres, such as a login of the CLI', () => {
    const roles = ['cli', 'of_cli', 'app'].map((name) => ({ name, options: 'LOGIN', password: null, until: null }))
    const members = [
      { role: 'cli', member: 'of_cli', admin: false },
      { role: 'postgres', member: 'cli', admin: false },
    ]
    const known = ['postgres']
    for (const sql of [
      sameRolesSql({ roles, members, known, knownMembers: [], settings: [] }),
      rolesSql({ roles, members, known, database: 'postgres' }),
    ]) {
      expect(sql).toContain('grant "postgres" to "cli"')
      expect(sql).toContain('grant "app" to postgres with admin true')
      expect(sql).not.toMatch(/grant "(of_)?cli" to postgres/)
    }
  })

  it('gives roles that come with a restore to postgres on 16 and later', () => {
    const sql = rolesSql({
      roles: [{ name: 'app', options: 'LOGIN' }],
      known: ['postgres'],
      members: [],
      database: 'postgres',
    })
    expect(sql).toContain('>= 160000')
    expect(sql).toContain('grant "app" to postgres with admin true, inherit false, set false')
  })
})

describe('the settings of the old database on the new one', () => {
  it('copies those of the database itself', () => {
    expect(
      sameDatabaseSql({
        database: 'postgres',
        settings: [
          { role: null, setting: "app.greeting=it's" },
          { role: 'anon', setting: 'search_path="$user", public' },
        ],
        grants: [
          { privilege: 'CONNECT', grantee: null, option: false },
          { privilege: 'CREATE', grantee: 'app', option: true },
        ],
        limit: 50,
      }).split('\n')
    ).toEqual([
      `alter database "postgres" set "app"."greeting" = 'it''s';`,
      `alter role "anon" in database "postgres" set "search_path" = "$user", public;`,
      'grant CONNECT on database "postgres" to public;',
      'grant CREATE on database "postgres" to "app" with grant option;',
      'alter database "postgres" connection limit 50;',
    ])
  })

  it("keeps an operator's own and says which the new version does not know", () => {
    const { text, lost } = keptSettings(
      [
        { name: 'work_mem', value: '8MB' },
        { name: 'work_mem', value: '16MB' },
        { name: 'archive_command', value: 'x' },
        { name: 'shared_preload_libraries', value: 'timescaledb' },
        { name: 'old_snapshot_threshold', value: '1h' },
        { name: 'auto_explain.log_min_duration', value: '1s' },
      ],
      ['work_mem', 'archive_command', 'shared_preload_libraries']
    )
    expect(text).toBe("work_mem = '16MB'\nauto_explain.log_min_duration = '1s'\n")
    expect(lost).toEqual(['old_snapshot_threshold'])
  })
})

describe('roles nobody may join', () => {
  it('has those of the new version and those Socket added to the old one', () => {
    expect(reservedRoles('a, b, pg_write_all_data', 'a, b, c')).toBe('a, b, c, pg_write_all_data')
    expect(reservedRoles('a, b', 'b, a, c')).toBeNull()
    expect(reservedRoles('', '')).toBeNull()
  })

  it('leaves roles of the database image out of the hands of the owner', () => {
    const sql = sameRolesSql({
      roles: ['supabase_new_admin', 'app'].map((name) => ({
        name,
        options: 'NOLOGIN',
        password: null,
        until: null,
      })),
      members: [],
      settings: [],
      known: ['postgres'],
      knownMembers: [],
    })
    expect(sql).toContain('create role "supabase_new_admin"')
    expect(sql).not.toContain('grant "supabase_new_admin" to postgres')
    expect(sql).toContain('grant "app" to postgres')
  })
})

describe('what a move needs', () => {
  it('asks for room for both databases, a backup and the download', () => {
    expect(neededBytes({ databaseBytes: 10 * GB, imageHere: true })).toBe(21 * GB)
    expect(neededBytes({ databaseBytes: 10 * GB, imageHere: false })).toBe(23 * GB)
    expect(stopSeconds(0)).toBe(60)
    expect(stopSeconds(20 * 1024 ** 2 * 60)).toBe(120)
    expect(availableMemory('MemTotal: 9 kB\nMemAvailable:    2048 kB\n')).toBe(2048 * 1024)
    expect(availableMemory('')).toBeNull()
  })

  it('names what is missing afterwards, a few at a time', () => {
    expect(missingFrom(['a', 'b'], ['b', 'a', 'c'])).toEqual({
      count: 0,
      text: '',
    })
    expect(missingFrom(['a', 'b', 'c'], [], 2)).toEqual({
      count: 3,
      text: 'a, b, and more',
    })
  })

  it('compares rows by their content where that is quick, and counts them otherwise', () => {
    expect(rowsQuery('public', 'my "t"', ['id'], false)).toBe(
      'select count(*) from only "public"."my ""t""" t'
    )
    expect(rowsQuery('public', 'a', ['id', 'x y'], true)).toContain('row(t."id", t."x y")::text')
  })
})

describe('the worker of a move', () => {
  const container = (name) => ({
    Name: `/${name}`,
    Config: { Env: ['POSTGRES_PASSWORD=pw', 'POSTGRES_DB=postgres'] },
    Mounts: [
      {
        Type: 'volume',
        Name: `${name}-config`,
        Destination: '/etc/postgresql-custom',
      },
      { Type: 'volume', Name: 'backups', Destination: '/app/backups' },
    ],
  })
  const build = (request) =>
    buildBackupJob({
      job: checkBackupJobRequest(request),
      prefix: 'default-',
      self: { Image: 'sha256:studio', HostConfig: { Binds: [] } },
      studio: container('default-studio'),
      target: {
        db: container(request.ref === 'default' ? 'default-db-17' : `socket-${request.ref}-db`),
        storage: null,
      },
      source: null,
      network: 'app_default',
      firstData: request.ref === 'default' ? 'app_db-data' : null,
    })

  it('knows its version and starts again after a crash, only when data is on the way', () => {
    expect(checkBackupJobRequest({ type: 'postgres-move' })).toMatchObject({
      postgres: 17,
      usesDocker: true,
      quiet: false,
    })
    expect(() => checkBackupJobRequest({ type: 'postgres-move', postgres: 16 })).toThrow()
    for (const type of MOVE_JOBS) {
      expect(build({ type, ref: 'default' }).HostConfig.RestartPolicy.Name).toBe(
        RESUMES.includes(type) ? 'unless-stopped' : 'no'
      )
    }
  })

  it('gets the first data volume of the first project, and talks to the usual address', () => {
    const first = build({ type: 'postgres-undo', ref: 'default' })
    expect(first.HostConfig.Binds).toContain('app_db-data:/first-data')
    expect(first.Env).toContain('PGHOST=default-db')
    expect(first.Env).toContain('SOCKET_JOB_DB=default-db-17')
    const own = build({ type: 'postgres-move', ref: 'abcdefgh' })
    expect(own.HostConfig.Binds.join()).not.toContain('/first-data')
    expect(own.Env).toContain('SOCKET_JOB_POSTGRES=17')
  })
})

const TOC = `;
;     Dumped from database version: 15.8
;
2; 3079 1 EXTENSION - pg_graphql
3; 3079 2 EXTENSION - pgmq
4; 1255 10 FUNCTION public add(integer, integer) postgres
5; 0 0 ACL public FUNCTION add(integer, integer) postgres
6; 0 0 ACL extensions FUNCTION pg_stat_statements_reset(userid oid, dbid oid, queryid bigint) supabase_admin
7; 1259 11 TABLE pgmq q_emails postgres
8; 0 0 ACL pgmq TABLE q_emails postgres
9; 0 0 ACL pgmq TABLE q_old_queue postgres
10; 0 0 SEQUENCE SET pgmq q_old_queue_msg_id_seq postgres
11; 3466 12 EVENT TRIGGER - shop_watch postgres
13; 6104 14 PUBLICATION - shop_changes postgres
12; 3466 13 EVENT TRIGGER - issue_pg_net_access supabase_admin
`
  // pg_restore leaves a space where an extension's owner would be
  .replace(/( EXTENSION - \S+)$/gm, '$1 ')

describe('a backup on another version', () => {
  const parts = filterToc(TOC)

  it('says which version it is from and what it needs', () => {
    expect(parts.major).toBe(15)
    expect(parts.extensions).toEqual(['pg_graphql', 'pgmq'])
    expect(filterToc('').major).toBeNull()
    const all = ['pg_graphql', 'pgmq']
    const ask = (options) => whyNotHere({ major: 15, extensions: all, available: all, ...options })
    expect(ask({ here: 17 })).toBeNull()
    expect(ask({ here: 15, major: 17 })).toContain('which cannot read it')
    expect(ask({ here: 17, extensions: ['timescaledb'] })).toContain('Postgres 17 does not have')
    expect(ask({ here: 15, extensions: ['made_up'] })).toContain('which the backup needs: made_up.')
  })

  it('restores what an extension or a person could react to at the end, in order', async () => {
    expect(parts.toc).not.toMatch(/shop_watch|shop_changes|pg_stat_statements_reset|q_old_queue/)
    expect(parts.toc).toMatch(/issue_pg_net_access/)
    expect(parts.toc).toMatch(/ACL public FUNCTION add/)
    expect(parts.toc).toMatch(/ACL pgmq TABLE q_emails/)
    expect(parts.emptyQueues).toEqual(['old_queue'])

    const read = []
    const sql = await tailSql(parts, {
      script: '-- catch up',
      entries: async (toc) => {
        read.push(toc)
        return toc.includes('EVENT TRIGGER')
          ? 'CREATE EVENT TRIGGER shop_watch;\nALTER EVENT TRIGGER shop_watch OWNER TO postgres;'
          : 'GRANT ALL ON FUNCTION extensions.pg_stat_statements_reset(oid) TO postgres;'
      },
    })
    expect(read).toHaveLength(2)
    const order = [
      'exception when undefined_function',
      '-- catch up',
      'create extension pg_graphql',
      "pgmq.create('old_queue')",
      'SET ROLE postgres;\nCREATE EVENT TRIGGER',
    ]
    const at = order.map((text) => sql.indexOf(text))
    expect(at.every((place) => place >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('leaves out only the permission that fails', () => {
    const sql = eachPermission(
      'SET x = 1;\nGRANT ALL ON FUNCTION a(b) TO c;\nREVOKE ALL ON FUNCTION d() FROM PUBLIC;'
    )
    expect(sql.split('\n')[0]).toBe('SET x = 1;')
    expect(sql.match(/do \$socket\$/g)).toHaveLength(2)
  })

  it('drops lines a server does not know without touching the bytes of the others', async () => {
    const data = Buffer.concat([
      Buffer.from('SET transaction_timeout = 0;\n\\restrict abc\na\u2028b\tc\\r\n'),
      Buffer.from([0xff, 0xfe, 0x0d, 0x0a]),
      Buffer.from('last'),
    ])
    const filter = dropLines(UNKNOWN_TO_OLDER_SERVERS)
    for (const byte of data) filter.write(Buffer.from([byte]))
    filter.end()
    const out = Buffer.concat(await filter.toArray())
    expect(out.equals(data.subarray(data.indexOf('a\u2028b')))).toBe(true)
  })
})

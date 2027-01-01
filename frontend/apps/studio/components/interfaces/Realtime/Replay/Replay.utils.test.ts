import { describe, expect, it } from 'vitest'

import {
  formatPayload,
  parseScope,
  prefixProblem,
  readReplayState,
  REPLAY_OFF_POLICY,
  REPLAY_READ_POLICY,
  REPLAY_STORE_POLICY,
  replayExample,
  saveAccessSql,
  storedMessagesSql,
  TURN_OFF_SQL,
  type MessagesPolicy,
  type ReplayFacts,
  type StoredMessage,
} from './Replay.utils'

// As Postgres 15 prints them in pg_policies
const READ = "(extension = 'broadcast'::text)"
const STORE = "(extension = ANY (ARRAY['broadcast'::text, 'persistence'::text]))"
const PREFIX = "starts_with(( SELECT realtime.topic() AS topic), 'room:'::text)"
const OWN =
  "(( SELECT realtime.topic() AS topic) = ('user:'::text || (( SELECT auth.uid() AS uid))::text))"

const policy = (name: string, more: Partial<MessagesPolicy> = {}): MessagesPolicy => ({
  name,
  permissive: true,
  command: 'SELECT',
  roles: ['authenticated'],
  using: null,
  check: null,
  ...more,
})
const read = (more: Partial<MessagesPolicy> = {}) =>
  policy(REPLAY_READ_POLICY, { using: `(${READ} AND ${PREFIX})`, ...more })
const store = (more: Partial<MessagesPolicy> = {}) =>
  policy(REPLAY_STORE_POLICY, {
    command: 'INSERT',
    check: `(${STORE} AND ${PREFIX})`,
    ...more,
  })
const off = () =>
  policy(REPLAY_OFF_POLICY, {
    permissive: false,
    command: 'INSERT',
    roles: ['public'],
    check: "(extension <> 'persistence'::text)",
  })
const facts = (...policies: MessagesPolicy[]): ReplayFacts => ({
  has_table: true,
  has_expiry: true,
  policies,
})

describe('parseScope', () => {
  it('reads them from the PHP edition, whose column is a varchar', () => {
    const text = "((extension)::text = 'broadcast'::text)"
    expect(parseScope(text, 'read')).toEqual({ kind: 'all' })
    expect(parseScope(`(${text} AND ${PREFIX})`, 'read')).toEqual({ kind: 'prefix', prefix: 'room:' })
    for (const list of [
      "(ARRAY['broadcast'::character varying, 'persistence'::character varying])::text[]",
      "ARRAY[('broadcast'::character varying)::text, ('persistence'::character varying)::text]",
    ]) {
      const store = `((extension)::text = ANY (${list}))`
      expect(parseScope(store, 'store')).toEqual({ kind: 'all' })
      expect(parseScope(`(${store} AND ${OWN})`, 'store')).toEqual({ kind: 'own', prefix: 'user:' })
      expect(parseScope(store, 'read')).toBeUndefined()
    }
  })

  it('reads back each kind of scope this page writes', () => {
    expect(parseScope(READ, 'read')).toEqual({ kind: 'all' })
    expect(parseScope(`(${READ} AND ${PREFIX})`, 'read')).toEqual({
      kind: 'prefix',
      prefix: 'room:',
    })
    expect(parseScope(`(${STORE} AND ${OWN})`, 'store')).toEqual({
      kind: 'own',
      prefix: 'user:',
    })
  })

  it('reads functions printed without their schema, as Studio gets them', () => {
    const unqualified = OWN.replace('auth.uid()', 'uid()').replace('realtime.topic()', 'topic()')
    expect(parseScope(`(${READ} AND ${unqualified})`, 'read')).toEqual({
      kind: 'own',
      prefix: 'user:',
    })
  })

  it('undoes the quotes of a name with an apostrophe in it', () => {
    const expression = `(${READ} AND starts_with(( SELECT realtime.topic() AS topic), 'bob''s:'::text))`
    expect(parseScope(expression, 'read')).toEqual({
      kind: 'prefix',
      prefix: "bob's:",
    })
  })

  it('does not pretend to understand a condition somebody added to', () => {
    expect(parseScope(`(${READ} AND is_admin())`, 'read')).toBeUndefined()
    expect(parseScope(`(${READ} AND ${PREFIX} AND is_admin())`, 'read')).toBeUndefined()
    expect(parseScope('true', 'read')).toBeUndefined()
    expect(parseScope(READ, 'store')).toBeUndefined()
    expect(parseScope(null, 'read')).toBeUndefined()
  })
})

describe('readReplayState', () => {
  it('says so when Realtime is missing or too old', () => {
    expect(readReplayState({ ...facts(), has_table: false, has_expiry: false }).status).toBe(
      'unsupported'
    )
    expect(readReplayState({ ...facts(), has_expiry: false }).status).toBe('unsupported')
  })

  it('is not set up without policies of its own, and names the others', () => {
    const state = readReplayState(
      facts(policy('members can join'), policy('no spam', { permissive: false, command: 'INSERT' }))
    )
    expect(state.status).toBe('not-set-up')
    expect(state.editedByHand).toBe(false)
    expect(state.otherPolicies).toEqual(['members can join'])
  })

  it('shows what was saved', () => {
    expect(readReplayState(facts(read(), store()))).toEqual({
      status: 'on',
      access: {
        readers: 'users',
        clientsStore: true,
        scope: { kind: 'prefix', prefix: 'room:' },
      },
      editedByHand: false,
      otherPolicies: [],
    })
  })

  it('knows when only the server stores messages', () => {
    expect(readReplayState(facts(read())).access?.clientsStore).toBe(false)
  })

  it('reads the public key in either order', () => {
    const roles = ['authenticated', 'anon']
    expect(readReplayState(facts(read({ roles }), store({ roles }))).access?.readers).toBe(
      'everyone'
    )
  })

  it('stays off however much the other policies allow, and keeps the saved access', () => {
    const state = readReplayState(facts(read(), store(), off(), policy('all', { command: 'ALL' })))
    expect(state.status).toBe('off')
    expect(state.access?.scope).toEqual({ kind: 'prefix', prefix: 'room:' })
  })

  it('notices policies that were changed by hand', () => {
    for (const changed of [
      facts(read({ using: 'true' }), store()),
      facts(read(), store({ check: `(${STORE} AND ${OWN})` })),
      facts(read(), store({ roles: ['anon'] })),
      facts(read({ roles: ['public'] })),
      facts(read({ permissive: false })),
      facts(store()),
    ]) {
      const state = readReplayState(changed)
      expect(state.access).toBeUndefined()
      expect(state.editedByHand).toBe(true)
    }
  })
})

describe('prefixProblem', () => {
  it('accepts ordinary names', () => {
    expect(prefixProblem('room:')).toBeUndefined()
    expect(prefixProblem("bob's room ")).toBeDefined()
    expect(prefixProblem("bob's-room")).toBeUndefined()
  })

  it('explains what is wrong with others', () => {
    expect(prefixProblem('  ')).toMatch(/Enter how/)
    expect(prefixProblem('a\\b')).toMatch(/backslashes/)
    expect(prefixProblem('realtime:room')).toMatch(/Leave out realtime:/)
    expect(prefixProblem('x'.repeat(101))).toMatch(/100 characters/)
  })
})

describe('saveAccessSql', () => {
  it('gives signed-in users the channels that start the same way', () => {
    const sql = saveAccessSql({
      readers: 'users',
      clientsStore: true,
      scope: { kind: 'prefix', prefix: 'room:' },
    })
    expect(sql).toContain('for select to authenticated\n')
    expect(sql).toContain(
      "extension = 'broadcast' and starts_with((select realtime.topic()), 'room:')"
    )
    expect(sql).toContain("extension in ('broadcast', 'persistence') and starts_with(")
    expect(sql).not.toContain('anon')
  })

  it('writes no store policy when only the server stores, and removes the old one', () => {
    const sql = saveAccessSql({
      readers: 'users',
      clientsStore: false,
      scope: { kind: 'all' },
    })
    expect(sql).toContain(`drop policy if exists "${REPLAY_STORE_POLICY}"`)
    expect(sql).not.toContain('for insert')
  })

  it('never gives a visitor a channel of their own', () => {
    const sql = saveAccessSql({
      readers: 'everyone',
      clientsStore: true,
      scope: { kind: 'own', prefix: 'user:' },
    })
    expect(sql).not.toContain('anon')
    expect(sql).toContain("(select realtime.topic()) = 'user:' || (select auth.uid())::text")
  })

  it('leaves the off switch alone', () => {
    const sql = saveAccessSql({
      readers: 'users',
      clientsStore: true,
      scope: { kind: 'all' },
    })
    expect(sql).not.toContain(REPLAY_OFF_POLICY)
    expect(TURN_OFF_SQL).toContain('as restrictive for insert to public')
  })

  it('keeps a name with quotes inside its string', () => {
    const sql = saveAccessSql({
      readers: 'users',
      clientsStore: false,
      scope: { kind: 'prefix', prefix: "x') or true --" },
    })
    expect(sql).toContain("'x'') or true --')")
  })

  it('refuses an empty name, which would cover every channel', () => {
    expect(() =>
      saveAccessSql({
        readers: 'users',
        clientsStore: true,
        scope: { kind: 'prefix', prefix: '' },
      })
    ).toThrow(/Enter how/)
  })
})

describe('storedMessagesSql', () => {
  it('lists every channel until one is searched for', () => {
    expect(storedMessagesSql()).not.toContain('starts_with')
    expect(storedMessagesSql(" it's ")).toContain("starts_with(topic, 'it''s')")
  })
})

describe('formatPayload', () => {
  const message = (more: Partial<StoredMessage>): StoredMessage => ({
    id: '1',
    topic: 'room:1',
    event: 'message',
    inserted_at: '2026-12-27T00:00:00.000Z',
    expires_at: null,
    payload: null,
    payload_length: 0,
    binary_bytes: null,
    ...more,
  })

  it('shows JSON, binary and cut-off messages', () => {
    expect(formatPayload(message({ payload: '{"a": 1}', payload_length: 8 }))).toBe(
      '{\n  "a": 1\n}'
    )
    expect(formatPayload(message({ binary_bytes: 12 }))).toBe('Binary, 12 bytes')
    expect(formatPayload(message({}))).toBe('No payload')
    expect(formatPayload(message({ payload: '{"a": "xx', payload_length: 5200 }))).toBe(
      '{"a": "xx\n… 1,200 more characters'
    )
  })
})

describe('replayExample', () => {
  const access = { readers: 'users', clientsStore: true } as const

  it('uses the saved channels and the chosen window', () => {
    const code = replayExample({ ...access, scope: { kind: 'prefix', prefix: 'chat:' } }, 3600)
    expect(code).toContain('supabase.channel("chat:1"')
    expect(code).toContain('persist: { ttl: 3600 }')
    expect(code).toContain('Date.now() - 3600 * 1000')
  })

  it('puts the user in a channel of their own, and keeps the longest window simple', () => {
    const code = replayExample({ ...access, scope: { kind: 'own', prefix: 'user:' } }, 259200)
    expect(code).toContain('supabase.channel(`user:${user.id}`')
    expect(code).toContain('persist: true')
  })

  it('says where to send from when apps may not store', () => {
    const code = replayExample({ ...access, clientsStore: false, scope: { kind: 'all' } }, 300)
    expect(code).toContain('On your server, with the service role key')
  })
})

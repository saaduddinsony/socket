import { describe, expect, it } from 'vitest'

import {
  accessRuleNames,
  clearTopicSql,
  createAccessRuleSql,
  deleteMessageSql,
  dropPolicySql,
  formatBytes,
  parseReplayMessages,
  parseReplayPolicies,
  parseReplayState,
  parseReplayTopics,
  parseReplayTotals,
  policyAbilities,
  replayMessagesSql,
  replaySnippet,
  replayStateSql,
  replayTopicsSql,
  replayTotalsSql,
  sendStoredMessageSql,
  setStoringSql,
  setWindowSql,
  validateAccessRule,
  windowLabel,
  windowSecondsFromTrigger,
  type AccessRule,
  type ReplayPolicy,
} from './replay'

const rule = (patch: Partial<AccessRule> = {}): AccessRule => ({
  match: 'prefix',
  topic: 'room:',
  role: 'authenticated',
  replay: true,
  send: true,
  store: true,
  ...patch,
})

const policy = (patch: Partial<ReplayPolicy> = {}): ReplayPolicy => ({
  name: 'p',
  command: 'INSERT',
  roles: ['authenticated'],
  permissive: true,
  using: null,
  check: null,
  ...patch,
})

describe('replay state', () => {
  it('reads only the catalog, so it runs on a database Realtime never touched', () => {
    const sql = replayStateSql()
    expect(sql).toContain("to_regclass('realtime.messages')")
    expect(sql).not.toMatch(/from\s+realtime\.messages/i)
  })

  it('reads the answer', () => {
    expect(
      parseReplayState([
        {
          has_table: true,
          ready: true,
          storing_off: true,
          window_trigger:
            "CREATE TRIGGER socket_replay_window BEFORE INSERT ON realtime.messages FOR EACH ROW EXECUTE FUNCTION realtime.socket_replay_window('3600')",
        },
      ])
    ).toEqual({
      hasTable: true,
      ready: true,
      storingOff: true,
      windowSeconds: 3600,
    })
  })

  it('is not ready when the answer is empty or the table is old', () => {
    expect(parseReplayState([])).toEqual({
      hasTable: false,
      ready: false,
      storingOff: false,
      windowSeconds: null,
    })
    expect(parseReplayState([{ has_table: true, ready: false }]).ready).toBe(false)
  })

  it('takes the window only from a trigger it understands', () => {
    expect(windowSecondsFromTrigger(null)).toBeNull()
    expect(windowSecondsFromTrigger("... EXECUTE FUNCTION other('60')")).toBeNull()
    expect(windowSecondsFromTrigger("... realtime.socket_replay_window('0')")).toBeNull()
    // 72 hours or more is Realtime's own limit, not a shorter window
    expect(windowSecondsFromTrigger("... realtime.socket_replay_window('259200')")).toBeNull()
    expect(windowSecondsFromTrigger("... realtime.socket_replay_window('300')")).toBe(300)
  })
})

describe('stored messages', () => {
  it('counts only what replay can return: broadcasts on private channels', () => {
    for (const sql of [replayTotalsSql(), replayTopicsSql(), replayMessagesSql('room:1')]) {
      expect(sql).toContain("extension = 'broadcast' and private")
    }
  })

  it('quotes a channel name', () => {
    expect(replayMessagesSql("it's")).toContain("topic = 'it''s'")
    expect(clearTopicSql("x'; drop table t; --")).toContain("topic = 'x''; drop table t; --'")
  })

  it('reads totals, channels and messages', () => {
    expect(
      parseReplayTotals([
        {
          stored: '12',
          replayable: '7',
          topics: '2',
          oldest: 'T',
          bytes: '8192',
        },
      ])
    ).toEqual({
      stored: 12,
      replayable: 7,
      topics: 2,
      oldest: 'T',
      bytes: 8192,
    })
    expect(parseReplayTotals(undefined).stored).toBe(0)
    expect(parseReplayTopics([{ topic: 'a', stored: 3, replayable: 1, latest: null }])).toEqual([
      { topic: 'a', stored: 3, replayable: 1, latest: null },
    ])
    expect(
      parseReplayMessages([
        {
          id: 'i',
          inserted_at_raw: '2026-12-27 02:14:16.559856',
          inserted_at: '2026-12-27T02:14:16.559Z',
          event: 'message',
          payload: { n: 1 },
          binary_bytes: null,
          expires_at: null,
          replayable: true,
        },
      ])[0]
    ).toMatchObject({
      id: 'i',
      insertedAtRaw: '2026-12-27 02:14:16.559856',
      payload: { n: 1 },
      binaryBytes: null,
      expiresAt: null,
      replayable: true,
    })
  })

  it('deletes one message by its id and its exact time', () => {
    const sql = deleteMessageSql({
      id: 'abc',
      insertedAtRaw: '2026-12-27 02:14:16.559856',
    })
    expect(sql).toContain("id = 'abc'::uuid")
    expect(sql).toContain("inserted_at = '2026-12-27 02:14:16.559856'::timestamp")
  })

  it('sends from the database to a private channel', () => {
    expect(sendStoredMessageSql('room:1', 'message', { text: "it's" })).toBe(
      `select realtime.send('{"text":"it''s"}'::jsonb, 'message', 'room:1', true)`
    )
  })
})

describe('settings', () => {
  it('stops apps from storing with a restrictive policy, and lets them again by dropping it', () => {
    const off = setStoringSql(false)
    expect(off).toContain('create policy socket_replay_storing_off on realtime.messages')
    expect(off).toContain('as restrictive for insert to public')
    expect(off).toContain("extension <> 'persistence'")
    // Safe to run twice
    expect(off).toContain('drop policy if exists socket_replay_storing_off')
    expect(setStoringSql(true).trim()).toBe(
      'drop policy if exists socket_replay_storing_off on realtime.messages;'
    )
  })

  it('shortens the window with a trigger and applies it to stored messages', () => {
    const sql = setWindowSql(3600)
    expect(sql).toContain('create or replace function realtime.socket_replay_window()')
    expect(sql).toContain("execute function realtime.socket_replay_window('3600')")
    expect(sql).toContain('update realtime.messages')
    expect(windowSecondsFromTrigger(`x realtime.socket_replay_window('3600')`)).toBe(3600)
  })

  it('removes the trigger for 72 hours, which is what Realtime does by itself', () => {
    for (const sql of [setWindowSql(null), setWindowSql(259200)]) {
      expect(sql).toContain('drop trigger if exists socket_replay_window on realtime.messages')
      expect(sql).not.toContain('create trigger')
      expect(sql).not.toContain('update realtime.messages')
    }
  })

  it('refuses a window that is not a whole number of seconds', () => {
    expect(() => setWindowSql(0)).toThrow()
    expect(() => setWindowSql(1.5)).toThrow()
  })
})

describe('access rules', () => {
  it('writes a read policy and a write policy', () => {
    const sql = createAccessRuleSql(rule())
    expect(sql).toContain('for select to authenticated')
    expect(sql).toContain("using ((select realtime.topic()) like 'room:%')")
    expect(sql).toContain('for insert to authenticated')
    expect(sql).toContain("realtime.messages.extension in ('broadcast', 'persistence')")
  })

  it('leaves storing out when the rule does not allow it', () => {
    const sql = createAccessRuleSql(rule({ store: false, match: 'exact', topic: 'room:1' }))
    expect(sql).toContain("(select realtime.topic()) = 'room:1'")
    expect(sql).toContain("extension in ('broadcast')")
    expect(sql).not.toContain('persistence')
  })

  it('writes only the read policy for a rule that only replays', () => {
    const sql = createAccessRuleSql(rule({ send: false, store: false, match: 'any', role: 'anon' }))
    expect(sql).toContain('for select to anon')
    expect(sql).toContain('using (true)')
    expect(sql).not.toContain('for insert')
  })

  it('treats % and _ in a channel name as plain characters', () => {
    const sql = createAccessRuleSql(rule({ topic: '50%_off' }))
    expect(sql).toContain('50\\\\%\\\\_off%')
  })

  it('quotes a channel name that tries to end the statement', () => {
    const sql = createAccessRuleSql(rule({ match: 'exact', topic: "a'); drop table x; --" }))
    expect(sql).toContain("= 'a''); drop table x; --'")
  })

  it('says what is wrong with a rule', () => {
    expect(validateAccessRule(rule())).toBeNull()
    expect(validateAccessRule(rule({ topic: ' ' }))).toMatch(/channel name/)
    expect(validateAccessRule(rule({ replay: false, send: false, store: false }))).toMatch(
      /at least one/
    )
    expect(validateAccessRule(rule({ send: false }))).toMatch(/needs sending/)
    expect(() => createAccessRuleSql(rule({ topic: '' }))).toThrow()
  })

  it('names the policies of a rule, within the length Postgres keeps', () => {
    const names = accessRuleNames(rule({ topic: 'x'.repeat(200) }))
    expect(names.read.length).toBeLessThanOrEqual(63)
    expect(names.write.length).toBeLessThanOrEqual(63)
    expect(names.read).not.toBe(names.write)
  })

  it('drops a policy by its quoted name', () => {
    expect(dropPolicySql('a "b"')).toBe('drop policy if exists "a ""b""" on realtime.messages;')
  })

  it('reads policies, also when roles come as text', () => {
    const [first, second] = parseReplayPolicies([
      {
        name: 'a',
        command: 'select',
        roles: ['authenticated'],
        permissive: true,
        using: 'true',
        check: null,
      },
      {
        name: 'b',
        command: 'INSERT',
        roles: '{anon,authenticated}',
        permissive: false,
        using: null,
        check: 'x',
      },
    ])
    expect(first).toMatchObject({
      command: 'SELECT',
      roles: ['authenticated'],
      permissive: true,
    })
    expect(second).toMatchObject({
      roles: ['anon', 'authenticated'],
      permissive: false,
    })
  })

  it('tells what a policy allows from its command and its text', () => {
    expect(policyAbilities(policy({ command: 'SELECT', using: 'true' }))).toEqual({
      replay: true,
      send: false,
      store: false,
    })
    // Never looks at the extension: sending and storing both pass
    expect(policyAbilities(policy({ check: 'true' }))).toEqual({
      replay: false,
      send: true,
      store: true,
    })
    expect(
      policyAbilities(
        policy({
          check: "(extension = ANY (ARRAY['broadcast'::text, 'persistence'::text]))",
        })
      )
    ).toEqual({ replay: false, send: true, store: true })
    expect(policyAbilities(policy({ check: "(extension = 'broadcast'::text)" }))).toEqual({
      replay: false,
      send: true,
      store: false,
    })
    expect(policyAbilities(policy({ command: 'ALL', using: 'true' }))).toEqual({
      replay: true,
      send: true,
      store: true,
    })
    expect(policyAbilities(policy({ permissive: false, check: 'true' }))).toEqual({
      replay: false,
      send: false,
      store: false,
    })
  })
})

describe('wording', () => {
  it('names a window', () => {
    expect(windowLabel(null)).toBe('72 hours')
    expect(windowLabel(3600)).toBe('1 hour')
    expect(windowLabel(7200)).toBe('2 hours')
    expect(windowLabel(120)).toBe('2 minutes')
    expect(windowLabel(45)).toBe('45 seconds')
  })

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 KB')
    expect(formatBytes(100)).toBe('1 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GB')
  })

  it('puts the project address in the code to copy', () => {
    const code = replaySnippet('https://api.example.com/projects/abc')
    expect(code).toContain("createClient('https://api.example.com/projects/abc'")
    expect(code).toContain('persist: true')
    expect(code).toContain('replay: { since:')
    expect(code).toContain('private: true')
  })
})

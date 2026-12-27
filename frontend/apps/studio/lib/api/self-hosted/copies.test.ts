import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  addPlace,
  atMostBehind,
  copyLimitBytes,
  copyPassword,
  copySlot,
  dropPlace,
  lookAtCopy,
  lsnValue,
  newCopyId,
  refusal,
  REPLICATION_LOGIN,
  scramVerifier,
  whatWentWrong,
  whyGiveUp,
} from './copies'
// The service's own copy: both must name a place the same
// @ts-expect-error plain JavaScript without types
import { copySlot as serviceCopySlot, REPLICATION_LOGIN as SERVICE_LOGIN } from '../../../cluster/feeds.mjs'

const MB = 1024 * 1024
const GB = 1024 * MB

describe('names and passwords', () => {
  it('names a place the way the service on the link expects it', () => {
    const id = newCopyId()
    expect(id).toMatch(/^copy[a-z]{16}$/)
    expect(copySlot(id)).toBe(serviceCopySlot(id))
    expect(REPLICATION_LOGIN).toBe(SERVICE_LOGIN)
    // PostgreSQL cuts longer names off
    expect(copySlot(id).length).toBeLessThan(64)
    expect(() => copySlot("x'; drop table a; --")).toThrow()
  })

  it('sends the database a verifier and never the password', () => {
    const verifier = scramVerifier('a-password', Buffer.alloc(16, 1), 4096)
    expect(verifier).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/)
    // RFC 7677: the stored key is the hash of the client key
    const salted = crypto.pbkdf2Sync('a-password', Buffer.alloc(16, 1), 4096, 32, 'sha256')
    const client = crypto.createHmac('sha256', salted).update('Client Key').digest()
    expect(verifier).toContain(crypto.createHash('sha256').update(client).digest('base64'))
    const sql = addPlace(copySlot(newCopyId()), verifier)
    expect(sql).not.toContain('a-password')
  })

  it('has one password per project, and takes it away with the last copy', () => {
    const control = 'c'.repeat(64)
    expect(copyPassword(control, 'abcdef')).toMatch(/^[a-f0-9]{48}$/)
    expect(copyPassword(control, 'abcdef')).toBe(copyPassword(control, 'abcdef'))
    expect(copyPassword(control, 'abcdef')).not.toBe(copyPassword(control, 'ghijkl'))
    expect(dropPlace(copySlot(newCopyId()))).toContain(`ALTER ROLE ${REPLICATION_LOGIN} PASSWORD NULL`)
  })

  it('makes no copy of a database that does not protect the login', () => {
    expect(addPlace(copySlot(newCopyId()), 'v')).toContain('supautils.reserved_roles')
  })
})

describe('how much the database keeps for a copy', () => {
  it('is 1 GB, can be set, and never passes what PostgreSQL itself allows', () => {
    expect(copyLimitBytes({})).toBe(GB)
    expect(copyLimitBytes({ SOCKET_COPY_KEEP_MB: '256' })).toBe(256 * MB)
    expect(copyLimitBytes({ SOCKET_COPY_KEEP_MB: '1' })).toBe(64 * MB)
    expect(copyLimitBytes({ SOCKET_COPY_KEEP_MB: '999999' })).toBe(4 * GB)
    expect(copyLimitBytes({ SOCKET_COPY_KEEP_MB: 'much' })).toBe(GB)
  })

  const slot = { wal_status: 'reserved' }
  it.each([
    ['little is kept', { slot, heldBytes: 10 * MB, free: 50 * GB }, null],
    ['more than the limit is kept', { slot, heldBytes: 1100 * MB, free: 50 * GB }, /more than 1024 MB/],
    ['the disk is nearly full', { slot, heldBytes: 200 * MB, free: GB }, /nearly full/],
    ['the disk is nearly full for another reason', { slot, heldBytes: 16 * MB, free: GB }, null],
    ['PostgreSQL gave up already', { slot: { wal_status: 'lost' }, heldBytes: null, free: 50 * GB }, /behind/],
    ['the place is gone', { slot: undefined, heldBytes: null, free: 50 * GB }, /no longer keeps/],
  ])('when %s', (_name, input, expected) => {
    const reason = whyGiveUp({ ...input, limitBytes: GB })
    if (expected) expect(reason).toMatch(expected)
    else expect(reason).toBeNull()
  })
})

describe('how far a copy is behind', () => {
  const now = 1_000_000
  it('is nothing when it has everything, also in a database nobody writes to', () => {
    expect(atMostBehind({ nowMs: now, lsn: '0/5000', behindBytes: 0, replayedMs: 1, samples: [] })).toBe(0)
  })

  it('is never shown smaller than it may be, and uses the better of two proofs', () => {
    const at = (lsn: string, ms: number) => ({ at: ms, lsn: lsnValue(lsn) })
    const base = { nowMs: now, lsn: '0/5000', behindBytes: 0x1000 }
    // It has everything up to 0/4000, and the database was there 40 seconds ago
    const samples = [at('0/3000', now - 100_000), at('0/4000', now - 40_000), at('0/4800', now - 10_000)]
    expect(atMostBehind({ ...base, replayedMs: null, samples })).toBe(40_000)
    expect(atMostBehind({ ...base, replayedMs: now - 5_000, samples })).toBe(5_000)
    expect(atMostBehind({ ...base, replayedMs: now - 90_000, samples })).toBe(40_000)
    expect(atMostBehind({ ...base, replayedMs: null, samples: [] })).toBeNull()
  })

  it('reads positions past the first 4 GB', () => {
    expect(lsnValue('1/0')).toBe(BigInt(2) ** BigInt(32))
    expect(() => lookAtCopy("0/0'; select 1")).toThrow()
  })
})

describe('where a copy may go', () => {
  const far = { id: 'srv_1', name: 'Frankfurt', state: 'connected' as const }
  const main = { id: 'main', name: 'Main server', state: 'connected' as const }
  const base = { copies: [], databaseBytes: GB, free: 100 * GB }

  it('is any connected server with room, once each', () => {
    expect(refusal({ ...base, ref: 'abcdef', server: far })).toBeNull()
    expect(refusal({ ...base, ref: 'abcdef', server: main })).toBeNull()
    expect(refusal({ ...base, ref: 'abcdef', server: far, copies: [{ server: 'srv_1' }] })).toMatch(/already/)
    expect(refusal({ ...base, ref: 'abcdef', server: { ...far, state: 'out-of-contact' } })).toMatch(/not connected/)
    expect(refusal({ ...base, ref: 'abcdef', server: far, free: 2 * GB })).toMatch(/3\.2 GB/)
  })

  it("is this server only for the first project, whose database holds Socket's records", () => {
    expect(refusal({ ...base, ref: 'default', server: main })).toBeNull()
    expect(refusal({ ...base, ref: 'default', server: far })).toMatch(/stays on the main server/)
  })
})

describe('what a copy that does not answer says', () => {
  it('is its reason, not its log', () => {
    expect(
      whatWentWrong('2027-01-01 00:00:00.000 UTC [12] FATAL:  could not connect to the primary server')
    ).toBe('It says: could not connect to the primary server')
    expect(whatWentWrong('The database was copied')).toBeNull()
    expect(whatWentWrong('x@y FATAL:  the database system is shutting down')).toBeNull()
    expect(whatWentWrong(null)).toBeNull()
  })
})

// Addresses an administrator has banned from a project's public API (REST, auth, storage,
// functions, Realtime). The gateway reads these and turns the address away; nothing here reaches
// the dashboard, so a mistaken ban can always be undone from the dashboard.
//
// A ban is signed like the other records about people and access, so a row this server did not
// write is not believed or enforced, and the bans survive updates, redeploys and backups. The
// address or range is validated and normalised first, and ranges that would lock Socket out of
// itself — loopback, private and inner networks, the server's own proxies — are refused, because
// banning one of those would wall the gateway off from the services behind it.

import { isIPv4, isIPv6 } from 'node:net'

import { ensureMetadataSchema } from './metadata'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { recordIsGenuine, retireRecords, signRecord } from './server-keys'

function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export class NetworkBanError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// Address and range maths, without a dependency: an address becomes a number, a CIDR a
// [start, end] pair, so two ranges can be tested for overlap.
// ---------------------------------------------------------------------------

type Version = 4 | 6

const BITS: Record<Version, number> = { 4: 32, 6: 128 }

/** An IPv4 or IPv6 address as a BigInt, or null when it is neither. */
function addressToInt(address: string): { version: Version; value: bigint } | null {
  if (isIPv4(address)) {
    const parts = address.split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    return { version: 4, value: parts.reduce((acc, n) => (acc << 8n) | BigInt(n), 0n) }
  }
  if (isIPv6(address)) {
    // Node has already accepted the shape; expand :: and any embedded IPv4 tail.
    let head = address
    let tail = 0n
    const v4tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(address)
    if (v4tail) {
      const mapped = addressToInt(v4tail[1])
      if (!mapped) return null
      tail = mapped.value
      head = address.slice(0, v4tail.index) + ':0:0'
    }
    const [left, right] = head.split('::')
    const toGroups = (part: string) => (part ? part.split(':').filter(Boolean) : [])
    const leftGroups = toGroups(left)
    const rightGroups = right === undefined ? [] : toGroups(right)
    const missing = 8 - (v4tail ? 1 : 0) - leftGroups.length - rightGroups.length
    if (right === undefined && leftGroups.length + (v4tail ? 2 : 0) !== 8) return null
    if (missing < 0) return null
    const groups = [...leftGroups, ...Array(right === undefined ? 0 : missing).fill('0'), ...rightGroups]
    let value = 0n
    for (const group of groups) value = (value << 16n) | BigInt(parseInt(group || '0', 16))
    if (v4tail) value = (value << 32n) | tail
    return { version: 6, value }
  }
  return null
}

type Range = { version: Version; start: bigint; end: bigint; prefix: number }

/** Parses an address or CIDR into a normalised range, or null when it is malformed. */
export function parseCidr(input: string): Range | null {
  const text = input.trim()
  const slash = text.indexOf('/')
  const addressPart = slash === -1 ? text : text.slice(0, slash)
  const parsed = addressToInt(addressPart)
  if (!parsed) return null
  const bits = BITS[parsed.version]
  let prefix = bits
  if (slash !== -1) {
    const raw = text.slice(slash + 1)
    if (!/^\d{1,3}$/.test(raw)) return null
    prefix = Number(raw)
    if (prefix < 0 || prefix > bits) return null
  }
  const hostBits = BigInt(bits - prefix)
  const mask = hostBits === 0n ? 0n : (1n << hostBits) - 1n
  const start = parsed.value & ~mask
  return { version: parsed.version, start, end: start | mask, prefix }
}

const toAddress = (value: bigint, version: Version): string => {
  if (version === 4) {
    return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 0xffn)).join('.')
  }
  const groups: string[] = []
  for (let shift = 112n; shift >= 0n; shift -= 16n) groups.push(((value >> shift) & 0xffffn).toString(16))
  // Collapse the longest run of two or more zero groups to ::, the canonical IPv6 short form.
  let bestStart = -1
  let bestLen = 0
  let runStart = -1
  for (let i = 0; i <= groups.length; i++) {
    if (i < groups.length && groups[i] === '0') {
      if (runStart === -1) runStart = i
    } else if (runStart !== -1) {
      const len = i - runStart
      if (len > bestLen) {
        bestLen = len
        bestStart = runStart
      }
      runStart = -1
    }
  }
  if (bestLen < 2) return groups.join(':')
  const head = groups.slice(0, bestStart).join(':')
  const tail = groups.slice(bestStart + bestLen).join(':')
  return `${head}::${tail}`
}

/** The canonical text of a range: a bare address when it is a single host, else address/prefix. */
export function canonicalCidr(range: Range): string {
  const base = toAddress(range.start, range.version)
  return range.prefix === BITS[range.version] ? base : `${base}/${range.prefix}`
}

const overlaps = (a: Range, b: Range) =>
  a.version === b.version && a.start <= b.end && b.start <= a.end

/** Ranges that must never be banned, because the gateway reaches the services through them. */
const PROTECTED: string[] = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10', // carrier-grade NAT, used by some hosts for inner traffic
  '127.0.0.0/8',
  '169.254.0.0/16', // link-local, and the cloud metadata address
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4', // multicast
  '240.0.0.0/4',
  '::1/128',
  '::/128',
  'fc00::/7', // unique local
  'fe80::/10', // link-local
  'ff00::/8', // multicast
]


export type BanClassification = {
  cidr: string
  version: Version
  /** True when the range covers the address the request came from; allowed, but worth a warning. */
  hitsRequester: boolean
}

/**
 * Validates and normalises a ban target. Throws NetworkBanError when it is malformed, when it
 * covers everything, or when it would reach a protected range (loopback, private, the server's
 * own proxies). `requesterIp` and `proxies` are the resolved caller address and the server's own
 * proxy addresses; the proxies are protected, and a range that covers the caller is flagged.
 */
export function classifyBan(
  input: unknown,
  { requesterIp, proxies = [] }: { requesterIp?: string | null; proxies?: string[] } = {}
): BanClassification {
  if (typeof input !== 'string' || !input.trim()) {
    throw new NetworkBanError('Enter an IP address or range to ban.')
  }
  const range = parseCidr(input)
  if (!range) throw new NetworkBanError(`"${input.trim()}" is not an IP address or range.`)

  if (range.prefix === 0) {
    throw new NetworkBanError('Banning every address would lock everyone out, including you.')
  }

  const protectedRanges = [...PROTECTED, ...proxies.flatMap((p) => (parseCidr(p) ? [p] : []))]
  for (const entry of protectedRanges) {
    const guard = parseCidr(entry)
    if (guard && overlaps(range, guard)) {
      throw new NetworkBanError(
        'That range covers an address Socket needs to reach its own services, so it cannot be banned.'
      )
    }
  }

  const requester = requesterIp ? parseCidr(requesterIp) : null
  const hitsRequester = !!requester && overlaps(range, requester)
  return { cidr: canonicalCidr(range), version: range.version, hitsRequester }
}

// ---------------------------------------------------------------------------
// The signed store.
// ---------------------------------------------------------------------------

const PROJECT_REF = /^[a-z0-9][a-z0-9_-]{0,62}$/

type BanRow = {
  id: number
  project_ref: string
  cidr: string
  note: string | null
  created_by: string | null
  created_at: string
  signature: string | null
}

export type NetworkBan = {
  cidr: string
  note: string | null
  createdBy: string | null
  createdAt: string
}

const signatureFields = (projectRef: string, cidr: string) => [projectRef, cidr]

/** Rows this server wrote. A ban row with no genuine signature is not enforced. */
const believed = (rows: BanRow[]): BanRow[] =>
  rows.filter((row) => recordIsGenuine(row.signature, 'network-ban', signatureFields(row.project_ref, row.cidr)))

function assertRef(projectRef: string) {
  if (!PROJECT_REF.test(projectRef)) throw new NetworkBanError('Unknown project.', 404)
}

/** The project's bans, believed only, newest first. */
export async function listBans(projectRef: string): Promise<NetworkBan[]> {
  assertRef(projectRef)
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<BanRow>({
    query: `SELECT id, project_ref, cidr, note, created_by, created_at::text, signature
            FROM _socket_metadata.network_bans WHERE project_ref = $1 ORDER BY created_at DESC`,
    parameters: [projectRef],
  })
  if (error) throw error
  return believed(data ?? []).map((row) => ({
    cidr: row.cidr,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }))
}

/** Adds a ban (idempotent on the same normalised range). Returns the normalised classification. */
export async function addBan(
  projectRef: string,
  input: unknown,
  { note, createdBy, requesterIp, proxies }: {
    note?: string | null
    createdBy?: string | null
    requesterIp?: string | null
    proxies?: string[]
  } = {}
): Promise<BanClassification> {
  assertRef(projectRef)
  const classified = classifyBan(input, { requesterIp, proxies })
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `INSERT INTO _socket_metadata.network_bans (project_ref, cidr, note, created_by, signature)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (project_ref, cidr)
            DO UPDATE SET note = EXCLUDED.note, created_by = EXCLUDED.created_by,
                          created_at = NOW(), signature = EXCLUDED.signature`,
    parameters: [
      projectRef,
      classified.cidr,
      typeof note === 'string' ? note.slice(0, 500) : null,
      createdBy ?? null,
      signRecord('network-ban', signatureFields(projectRef, classified.cidr)),
    ],
  })
  if (error) throw error
  return classified
}

/** Removes bans by their normalised address or range. Returns how many rows went. */
export async function removeBans(projectRef: string, inputs: unknown[]): Promise<number> {
  assertRef(projectRef)
  const cidrs = (Array.isArray(inputs) ? inputs : [])
    .map((value) => {
      const range = typeof value === 'string' ? parseCidr(value) : null
      return range ? canonicalCidr(range) : null
    })
    .filter((value): value is string => !!value)
  if (cidrs.length === 0) return 0
  await ensureMetadataSchema()
  const removed = await executeQuery<{ signature: string | null }>({
    query: `DELETE FROM _socket_metadata.network_bans
            WHERE project_ref = $1 AND cidr = ANY($2) RETURNING signature`,
    parameters: [projectRef, cidrs],
  })
  if (removed.error) throw removed.error
  retireRecords((removed.data ?? []).map((row) => row.signature))
  return (removed.data ?? []).length
}

/** Every project's believed bans, grouped by ref, for building the gateway configuration. */
export async function bansByProject(): Promise<Map<string, string[]>> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<BanRow>({
    query: `SELECT id, project_ref, cidr, note, created_by, created_at::text, signature
            FROM _socket_metadata.network_bans`,
  })
  if (error) throw error
  const grouped = new Map<string, string[]>()
  for (const row of believed(data ?? [])) {
    const list = grouped.get(row.project_ref) ?? []
    list.push(row.cidr)
    grouped.set(row.project_ref, list)
  }
  return grouped
}

/** The IPv4 bans as plain addresses/ranges, for the Supabase-shaped management response. */
export async function bannedIpv4(projectRef: string): Promise<string[]> {
  return (await listBans(projectRef))
    .filter((ban) => parseCidr(ban.cidr)?.version === 4)
    .map((ban) => ban.cidr)
}

const V4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(\/(\d{1,2}))?$/

/**
 * An IPv4 address's IPv4-mapped IPv6 form, written as two hex groups (::ffff:cb00:7105), not as
 * ::ffff:203.0.113.5. Kong 2.8.1's bundled ipmatcher mis-parses the dotted-decimal form into its
 * IPv4 trie with a broken mask, turning the deny list into a match-all; the pure-hex form parses
 * cleanly into the IPv6 trie and matches only that address.
 */
function mappedV6(dotted: string): string {
  const o = dotted.split('.').map(Number)
  const hi = ((o[0] << 8) | o[1]).toString(16)
  const lo = ((o[2] << 8) | o[3]).toString(16)
  return `::ffff:${hi}:${lo}`
}

/**
 * The deny list the gateway should enforce: each ban, and for each IPv4 one its IPv4-mapped IPv6
 * form, so a ban catches an IPv4 client that reaches Kong over IPv6 in mapped form. (The
 * provisioner expands the runtime-pushed list the same way; this one feeds the copy baked into
 * kong.env, so the first project's bans survive a bare gateway restart.)
 */
export function kongDenyList(cidrs: string[]): string[] {
  const out: string[] = []
  for (const value of cidrs) {
    if (!parseCidr(value)) continue
    out.push(value)
    const m = V4.exec(value)
    if (m) {
      const prefix = m[3] === undefined ? 32 : Number(m[3])
      out.push(`${mappedV6(m[1])}/${96 + prefix}`)
    }
  }
  return out
}

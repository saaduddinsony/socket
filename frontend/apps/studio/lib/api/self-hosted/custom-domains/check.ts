// Looking at a domain from the outside: where its name leads, and whether HTTPS works.

import dns from 'node:dns/promises'
import https from 'node:https'
import net from 'node:net'

import { isPublicAddress } from '../oauth/safe-fetch'

const TIMEOUT_MS = 8000
/** The container answers with the domain's token here (provisioner/domains-lib.mjs) */
export const PROOF_PATH = '/.well-known/socket-domain'

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

/** The host in the address of this server's API, as people reach it. */
export function serverHost(): string | null {
  try {
    const host = new URL(env.SUPABASE_PUBLIC_URL ?? '').hostname.replace(/^\[|\]$/g, '')
    return host || null
  } catch {
    return null
  }
}

export async function addressesOf(host: string): Promise<string[]> {
  if (net.isIP(host)) return [host]
  const answers = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)])
  return answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : []))
}

/** The DNS record that makes a domain lead here. Null: this server has no public address. */
export async function wantedRecord(): Promise<{
  type: 'A' | 'AAAA' | 'CNAME'
  value: string
} | null> {
  const host = serverHost()
  if (!host) return null
  if (net.isIP(host)) {
    return isPublicAddress(host) ? { type: net.isIPv6(host) ? 'AAAA' : 'A', value: host } : null
  }
  return host.includes('.') && !/\.(local|localhost|internal|lan|home)$/.test(host)
    ? { type: 'CNAME', value: host }
    : null
}

export type DnsCheck = { ok: boolean; problem?: string; addresses: string[] }

export async function checkDns(hostname: string): Promise<DnsCheck> {
  const host = serverHost()
  const [addresses, expected] = await Promise.all([
    addressesOf(hostname),
    host ? addressesOf(host) : Promise.resolve([]),
  ])
  if (addresses.length === 0) {
    return {
      ok: false,
      addresses,
      problem: `${hostname} has no DNS record yet. A new record can take some time to be seen everywhere.`,
    }
  }
  // A server on a private network: nothing to compare with, so the request itself has to tell
  if (!expected.some(isPublicAddress)) return { ok: true, addresses }
  const foreign = addresses.filter((address) => !expected.includes(address))
  if (foreign.length === 0) return { ok: true, addresses }
  return {
    ok: false,
    addresses,
    problem:
      foreign.length === addresses.length
        ? `${hostname} points to ${foreign.slice(0, 3).join(', ')}, which is not this server.`
        : `${hostname} also points to ${foreign.slice(0, 3).join(', ')}, which is not this server. Remove that record.`,
  }
}

type Probe = { path: string; headers?: Record<string, string>; accept: (body: string) => boolean }

/** One HTTPS request for a name, to a given address. Says what is wrong in words. */
function request(
  hostname: string,
  connectTo: { address: string; port?: number },
  { path, headers, accept }: Probe
): Promise<string | null> {
  const ca = env.SOCKET_DOMAINS_ACME_CA_ROOT
    ? Buffer.from(env.SOCKET_DOMAINS_ACME_CA_ROOT, 'base64').toString('utf8')
    : undefined
  return new Promise((resolve) => {
    let settled = false
    const finish = (problem: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      call.destroy()
      resolve(problem)
    }
    const call = https.request(
      {
        host: connectTo.address,
        port: connectTo.port ?? 443,
        servername: hostname,
        path,
        headers: { ...headers, host: hostname },
        agent: false,
        ...(ca && { ca }),
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          body += chunk
          if (body.length > 16 * 1024) finish('Another program answers for this name.')
        })
        response.on('end', () =>
          finish(
            response.statusCode === 200 && accept(body)
              ? null
              : `HTTPS works, but another program answers for this name (status ${response.statusCode}).`
          )
        )
        response.on('error', () => finish('The connection broke off.'))
      }
    )
    const deadline = setTimeout(() => finish('It does not answer on port 443.'), TIMEOUT_MS)
    call.on('error', (error: NodeJS.ErrnoException) =>
      finish(
        /CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|SSL|EPROTO|ALTNAME/i.test(
          `${error.code} ${error.message}`
        )
          ? 'There is no certificate for it yet.'
          : 'It does not answer on port 443.'
      )
    )
    call.end()
  })
}

/**
 * Whether HTTPS works for a domain and leads to where it should.
 * @param reachableAt a container that answers for the domain, for servers that cannot reach
 *   their own public address from the inside
 * @returns what is wrong, or null
 */
export async function checkHttps(
  hostname: string,
  probe: Probe,
  reachableAt: string | null
): Promise<string | null> {
  const host = serverHost()
  const [addresses, own] = await Promise.all([
    addressesOf(hostname),
    host ? addressesOf(host) : Promise.resolve([]),
  ])
  // The name was typed by someone. It must not make this server talk to its own network.
  const address = addresses.find((entry) => isPublicAddress(entry) || own.includes(entry))
  const problem = address
    ? await request(hostname, { address }, probe)
    : `${hostname} does not lead to a public address.`
  if (problem === null || !reachableAt) return problem
  return (await request(hostname, { address: reachableAt }, probe)) === null ? null : problem
}

/** Socket answers for the domain itself: the token has to come back. */
export const tokenProbe = (token: string): Probe => ({
  path: PROOF_PATH,
  accept: (body) => body.trim() === token,
})

/**
 * Someone else's proxy answers for the domain: the project's Auth service has to answer to
 * the project's public key, which no other project would take.
 */
export const projectProbe = (publicKey: string): Probe => ({
  path: '/auth/v1/health',
  headers: { apikey: publicKey },
  accept: (body) => /"name"\s*:\s*"GoTrue"/.test(body),
})

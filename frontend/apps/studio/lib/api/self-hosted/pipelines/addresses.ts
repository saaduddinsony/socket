// Which addresses a pipeline may connect to, and a project's files in an outside S3 bucket.
//
// Studio runs inside the server's own network, next to services that ask for no login.
// A destination is typed in by a person, so without this check anybody who may make a
// pipeline could reach those services, or the hosting company's address for credentials.

import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

export class AddressError extends Error {}

const never = new BlockList()
const privateNetworks = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  // Link-local: where hosting companies hand out credentials
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  never.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [
  ['::', 127],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  // Hosting companies use this one on IPv6
  ['fd00:ec2::', 32],
] as const)
  never.addSubnet(address, prefix, 'ipv6')
for (const [address, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  privateNetworks.addSubnet(address, prefix, 'ipv4')
privateNetworks.addSubnet('fc00::', 7, 'ipv6')
// Alibaba's address for credentials is inside a range that is otherwise only private
never.addAddress('100.100.100.200', 'ipv4')

export const privateAddressesAllowed = (env: NodeJS.ProcessEnv = process.env) =>
  ['on', 'true', '1'].includes((env.SOCKET_PIPELINES_PRIVATE_ADDRESSES ?? '').toLowerCase())

/** The networks this container is on: where Socket's own services are */
function ownNetworks() {
  const own = new BlockList()
  for (const addresses of Object.values(networkInterfaces())) {
    for (const { cidr, family } of addresses ?? []) {
      if (!cidr) continue
      const [address, prefix] = cidr.split('/')
      own.addSubnet(address, Number(prefix), family === 'IPv4' ? 'ipv4' : 'ipv6')
    }
  }
  return own
}

/** An IPv4 address written as IPv6 is still that IPv4 address */
function plainAddress(address: string): { address: string; family: 'ipv4' | 'ipv6' } {
  const dotted = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (dotted) return { address: dotted[1], family: 'ipv4' }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
  if (hex) {
    const [high, low] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]
    return { address: [high >> 8, high & 255, low >> 8, low & 255].join('.'), family: 'ipv4' }
  }
  return { address, family: isIP(address) === 4 ? 'ipv4' : 'ipv6' }
}

export type AddressRules = {
  privateAllowed?: boolean
  /** Refuse the networks this container is on, for destinations that talk plain HTTP */
  refuseOwnNetworks?: boolean
}

export function addressProblem(raw: string, rules: AddressRules = {}): string | null {
  const { address, family } = plainAddress(raw)
  if (never.check(address, family)) return 'This address belongs to the server itself'
  if (privateNetworks.check(address, family)) {
    if (!(rules.privateAllowed ?? privateAddressesAllowed())) {
      return 'This address is inside a private network. Set SOCKET_PIPELINES_PRIVATE_ADDRESSES=on for Studio to allow it'
    }
    if (rules.refuseOwnNetworks && ownNetworks().check(address, family)) {
      return "This address is on Socket's own network, where its services are"
    }
  }
  return null
}

/**
 * Looks a host up and answers the address to connect to. The caller connects to that
 * address and not to the name, so a name cannot point somewhere else a moment later.
 */
export async function resolveAllowed(host: string, rules: AddressRules = {}): Promise<string> {
  const name = host.replace(/^\[|\]$/g, '')
  let addresses: string[]
  if (isIP(name)) addresses = [name]
  else {
    try {
      addresses = (await lookup(name, { all: true })).map(({ address }) => address)
    } catch {
      throw new AddressError(`The name ${name} could not be found`)
    }
  }
  let problem = `The name ${name} has no address`
  for (const address of addresses) {
    const found = addressProblem(address, rules)
    if (!found) return address
    problem = found
  }
  throw new AddressError(problem)
}

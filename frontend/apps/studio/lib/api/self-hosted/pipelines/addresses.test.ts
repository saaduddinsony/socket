import { describe, expect, it, vi } from 'vitest'

import { addressProblem, resolveAllowed } from './addresses'

vi.mock('node:os', () => {
  const networkInterfaces = () => ({ eth0: [{ cidr: '172.20.0.7/16', family: 'IPv4' }] })
  return { networkInterfaces, default: { networkInterfaces } }
})
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }))

describe('addresses a pipeline may connect to', () => {
  it.each([
    '127.0.0.1',
    '127.8.8.8',
    '0.0.0.0',
    '169.254.169.254',
    '100.100.100.200',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'fe80::1',
    'fd00:ec2::254',
    '64:ff9b::7f00:1',
  ])('never %s, whatever the settings', (address) => {
    expect(addressProblem(address, { privateAllowed: true })).toBeTruthy()
  })

  it.each(['10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', 'fd12::1', '::ffff:10.0.0.1'])(
    '%s only when private networks are allowed',
    (address) => {
      expect(addressProblem(address, { privateAllowed: false })).toContain(
        'SOCKET_PIPELINES_PRIVATE_ADDRESSES'
      )
      expect(addressProblem(address, { privateAllowed: true })).toBeNull()
    }
  )

  it('keeps web requests off the network Studio is on', () => {
    const rules = { privateAllowed: true, refuseOwnNetworks: true }
    expect(addressProblem('172.20.0.9', rules)).toContain("Socket's own network")
    expect(addressProblem('::ffff:172.20.0.9', rules)).toContain("Socket's own network")
    expect(addressProblem('172.21.0.9', rules)).toBeNull()
  })

  it.each(['8.8.8.8', '2606:4700::1111'])('allows %s', (address) => {
    expect(addressProblem(address, { privateAllowed: false })).toBeNull()
  })

  it('checks what a name points to, and answers that address', async () => {
    lookup.mockResolvedValueOnce([{ address: '127.0.0.1' }])
    await expect(resolveAllowed('sneaky.example.com')).rejects.toThrow('server itself')
    lookup.mockResolvedValueOnce([{ address: '10.0.0.1' }, { address: '93.184.216.34' }])
    expect(await resolveAllowed('example.com', { privateAllowed: false })).toBe('93.184.216.34')
    lookup.mockRejectedValueOnce(new Error('ENOTFOUND'))
    await expect(resolveAllowed('nowhere.example')).rejects.toThrow('could not be found')
  })
})

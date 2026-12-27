import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProvisionerError } from './project-stack'
import { applyServiceEnv, renderEnvFile, serviceConfigAvailable } from './service-config'

const callProvisioner = vi.hoisted(() => vi.fn())
vi.mock('./project-stack', async (original) => ({
  ...(await original<typeof import('./project-stack')>()),
  callProvisioner,
}))

let dir: string
const file = () => path.join(dir, 'storage.env')

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'service-config-'))
  vi.stubEnv('SOCKET_SERVICE_CONFIG_DIR', dir)
  callProvisioner.mockReset().mockResolvedValue({ restarted: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true })
})

describe('the settings file of a service', () => {
  it('gives the same text for the same settings', () => {
    expect(renderEnvFile({ B: 2, A: 'x' })).toBe("A='x'\nB='2'\n")
    expect(renderEnvFile({})).toBe('')
  })

  it('is read by a shell exactly as it was saved', () => {
    const value = `it's "quoted" $HOME \`id\` \\ ; echo no #`
    writeFileSync(file(), renderEnvFile({ S3_PROTOCOL_ACCESS_KEY_SECRET: value }))
    const read = execFileSync(
      'sh',
      ['-c', 'set -a; . "$1"; printf %s "$S3_PROTOCOL_ACCESS_KEY_SECRET"', 'sh', file()],
      { encoding: 'utf8' }
    )
    expect(read).toBe(value)
  })

  it('refuses a value of more than one line and a name that is not a variable', () => {
    expect(() => renderEnvFile({ A: 'one\ntwo' })).toThrow(/single line/)
    expect(() => renderEnvFile({ 'A; id': 'x' })).toThrow(/not a valid setting name/)
  })

  it('is unavailable on a server whose compose file does not share the folder', () => {
    vi.stubEnv('SOCKET_SERVICE_CONFIG_DIR', '')
    expect(serviceConfigAvailable()).toBe(false)
  })
})

describe('applying saved settings to a service', () => {
  it('writes the file and starts the service again', async () => {
    expect(await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1048576 })).toBe(true)
    expect(readFileSync(file(), 'utf8')).toBe("FILE_SIZE_LIMIT='1048576'\n")
    expect(callProvisioner).toHaveBeenCalledWith('POST', '/services/storage/restart')
  })

  it('does nothing when the service already has these settings', async () => {
    await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })
    callProvisioner.mockClear()
    expect(await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })).toBe(false)
    expect(callProvisioner).not.toHaveBeenCalled()
  })

  it('does not create a file or restart anything while nothing is saved', async () => {
    expect(await applyServiceEnv('storage', {})).toBe(false)
    expect(existsSync(file())).toBe(false)
    expect(callProvisioner).not.toHaveBeenCalled()
  })

  it('goes back to the start values when the saved setting is removed', async () => {
    await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })
    callProvisioner.mockClear()
    expect(await applyServiceEnv('storage', {})).toBe(true)
    expect(readFileSync(file(), 'utf8')).toBe('')
    expect(callProvisioner).toHaveBeenCalledTimes(1)
  })

  it('says that the setting is saved when the restart fails, and tries again later', async () => {
    callProvisioner.mockRejectedValueOnce(new ProvisionerError(503, 'not running'))
    await expect(applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })).rejects.toThrow(
      /saved, but the storage service could not be started again \(not running\)/
    )
    expect(readFileSync(file(), 'utf8')).toBe("FILE_SIZE_LIMIT='1'\n")

    // Same settings, so the file is not written again, but the restart is still owed
    expect(await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })).toBe(true)
    expect(callProvisioner).toHaveBeenCalledTimes(2)
    expect(await applyServiceEnv('storage', { FILE_SIZE_LIMIT: 1 })).toBe(false)
  })

  it('refuses on a server that cannot share the folder', async () => {
    vi.stubEnv('SOCKET_SERVICE_CONFIG_DIR', '')
    await expect(applyServiceEnv('storage', { A: 1 })).rejects.toThrow(/Update docker-compose.yml/)
  })
})

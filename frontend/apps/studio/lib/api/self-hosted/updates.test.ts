import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  compareVersions,
  getUpdateStatus,
  latestReleaseUrl,
  parseRelease,
  UPDATER_CONTRACT,
  resetUpdatesForTests,
  startUpdate,
} from './updates'
// @ts-expect-error The helper is plain JavaScript and has no types
import * as helper from '@/provisioner/update-lib.mjs'

const callProvisioner = vi.fn()
const createBackup = vi.fn()

vi.mock('./project-stack', () => ({
  callProvisioner: (...args: unknown[]) => callProvisioner(...args),
  provisionerConfigured: () => !!process.env.SOCKET_PROVISIONER_URL,
  ProvisionerError: class ProvisionerError extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message)
    }
  },
}))
vi.mock('./backups', () => ({
  createBackup: (...args: unknown[]) => createBackup(...args),
  BackupUnavailableError: class BackupUnavailableError extends Error {},
}))

const release = (version: string, extra = {}) => ({
  version,
  published_at: '2027-01-02T03:04:05Z',
  notes: '### Fixes\n- one',
  url: `https://github.com/saaduddinsony/socket/releases/tag/v${version}`,
  bundle: { name: `socket-stack-${version}.tar.gz`, sha256: 'a'.repeat(64) },
  ...extra,
})

function answerWith(status: number, body?: unknown) {
  const fetchMock = vi.fn(async () => new Response(body ? JSON.stringify(body) : null, { status }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  resetUpdatesForTests()
  callProvisioner.mockReset().mockResolvedValue({ state: 'idle' })
  createBackup.mockReset().mockResolvedValue({ name: 'socket-20270102T030405Z-manual.dump' })
  vi.stubEnv('SOCKET_VERSION', '1.0.0')
  vi.stubEnv('SOCKET_PROVISIONER_URL', 'http://default-provisioner:3002')
  vi.stubEnv('SOCKET_UPDATE_CHECK', 'true')
  vi.stubEnv('SOCKET_UPDATE_REPO', '')
  vi.stubEnv('SOCKET_UPDATE_MIRROR', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('the rules shared with the updater', () => {
  it('compares versions the same way', () => {
    for (const [a, b] of [
      ['1.0.0', '1.0.1'],
      ['0.10.0', '0.9.0'],
      ['', '0.0.1'],
      ['v2.0.0', '2.0.0'],
      ['20261226-02b582e', '0.1.0'],
    ]) {
      expect(Math.sign(compareVersions(a, b))).toBe(Math.sign(helper.compareVersions(a, b)))
    }
  })

  it('looks for the newest release in the same place', () => {
    expect(latestReleaseUrl('saaduddinsony/socket', '')).toBe(
      helper.releaseSource({ repo: 'saaduddinsony/socket' }).latest
    )
    expect(latestReleaseUrl('x/y', 'https://mirror.example.com/socket/')).toBe(
      helper.releaseSource({ mirror: 'https://mirror.example.com/socket/' }).latest
    )
    expect(() => latestReleaseUrl('not a repo', '')).toThrow()
  })
})

describe('parseRelease', () => {
  it('reads what the page shows', () => {
    expect(parseRelease(release('1.2.0'))).toEqual({
      version: '1.2.0',
      publishedAt: '2027-01-02T03:04:05Z',
      notes: '### Fixes\n- one',
      url: 'https://github.com/saaduddinsony/socket/releases/tag/v1.2.0',
      manualReason: null,
    })
  })

  it('drops a link that is not https and refuses an answer that is no release', () => {
    expect(parseRelease(release('1.2.0', { url: 'javascript:alert(1)' })).url).toBeNull()
    expect(() => parseRelease({ version: 'latest' })).toThrow()
    expect(() => parseRelease('<html>')).toThrow()
  })

  it('marks a release that this version cannot install with the button', () => {
    expect(parseRelease(release('2.0.0', { requires: { updater: 3 } })).manualReason).toMatch(
      /manual update/
    )
    expect(parseRelease(release('2.0.0', { requires: { updater: 2 } })).manualReason).toBeNull()
    // Studio and the updater in the same image must agree on what can be installed
    expect(UPDATER_CONTRACT).toBe(helper.UPDATER_CONTRACT)
  })
})

describe('getUpdateStatus', () => {
  it('reports a newer release as available', async () => {
    answerWith(200, release('1.1.0'))
    const status = await getUpdateStatus()
    expect(status).toMatchObject({
      currentVersion: '1.0.0',
      updateAvailable: true,
      canInstall: true,
      checkError: null,
      job: { state: 'idle' },
    })
    expect(status.latest?.version).toBe('1.1.0')
  })

  it('reports the same or an older release as up to date', async () => {
    answerWith(200, release('1.0.0'))
    expect((await getUpdateStatus()).updateAvailable).toBe(false)
  })

  it('offers any release to a build without a version number', async () => {
    vi.stubEnv('SOCKET_VERSION', '')
    answerWith(200, release('0.1.0'))
    const status = await getUpdateStatus()
    expect(status.currentVersion).toBeNull()
    expect(status.updateAvailable).toBe(true)
  })

  it('asks the release source once and then remembers the answer', async () => {
    const fetchMock = answerWith(200, release('1.1.0'))
    await getUpdateStatus()
    await getUpdateStatus()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await getUpdateStatus({ refresh: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('sends nothing about this server with the check', async () => {
    const fetchMock = answerWith(200, release('1.1.0'))
    await getUpdateStatus()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(
      'https://github.com/saaduddinsony/socket/releases/latest/download/socket-release.json'
    )
    expect(init.method).toBeUndefined()
    expect(init.body).toBeUndefined()
    expect(init.headers).toEqual({ 'User-Agent': 'socket-studio' })
  })

  it('makes no request when the check is turned off', async () => {
    vi.stubEnv('SOCKET_UPDATE_CHECK', 'false')
    const fetchMock = answerWith(200, release('1.1.0'))
    const status = await getUpdateStatus({ refresh: true })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(status).toMatchObject({ checkEnabled: false, latest: null, updateAvailable: false })
  })

  it('treats a source without releases as nothing to install', async () => {
    answerWith(404)
    const status = await getUpdateStatus()
    expect(status).toMatchObject({ latest: null, updateAvailable: false, checkError: null })
  })

  it('reports a source that cannot be reached without failing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      })
    )
    const status = await getUpdateStatus()
    expect(status.checkError).toMatch(/could not be reached/)
    expect(status.updateAvailable).toBe(false)
  })

  it('says why the button cannot install on a server without the helper', async () => {
    vi.stubEnv('SOCKET_PROVISIONER_URL', '')
    answerWith(200, release('1.1.0'))
    const status = await getUpdateStatus()
    expect(status.canInstall).toBe(false)
    expect(status.cannotInstallReason).toMatch(/by hand once/)
  })

  it('shows the progress the helper reports', async () => {
    answerWith(200, release('1.1.0'))
    callProvisioner.mockResolvedValue({ state: 'running', version: '1.1.0', step: 'Restarting' })
    expect((await getUpdateStatus()).job).toMatchObject({ state: 'running', step: 'Restarting' })
  })
})

describe('startUpdate', () => {
  it('backs up first and then hands the version to the helper', async () => {
    answerWith(200, release('1.1.0'))
    const job = await startUpdate({ version: '1.1.0' })
    expect(job).toMatchObject({ state: 'running', version: '1.1.0', from: '1.0.0' })
    await settle()
    expect(createBackup).toHaveBeenCalledWith('manual')
    expect(callProvisioner).toHaveBeenCalledWith('POST', '/update', {
      version: '1.1.0',
      backup: 'socket-20270102T030405Z-manual.dump',
    })
    expect(createBackup.mock.invocationCallOrder[0]).toBeLessThan(
      callProvisioner.mock.invocationCallOrder.at(-1)!
    )
  })

  it('does not start the updater when the backup fails', async () => {
    answerWith(200, release('1.1.0'))
    createBackup.mockRejectedValue(new Error('Not enough disk space for a backup'))
    await startUpdate({ version: '1.1.0' })
    await settle()
    expect(callProvisioner).not.toHaveBeenCalledWith('POST', '/update', expect.anything())
    const { job } = await getUpdateStatus()
    expect(job).toMatchObject({ state: 'failed', rolledBack: true })
    expect(job.error).toMatch(/nothing was changed: Not enough disk space/)
  })

  it('skips the backup only when asked to', async () => {
    answerWith(200, release('1.1.0'))
    await startUpdate({ version: '1.1.0', backup: false })
    await settle()
    expect(createBackup).not.toHaveBeenCalled()
    expect(callProvisioner).toHaveBeenCalledWith('POST', '/update', { version: '1.1.0', backup: '' })
  })

  it('installs only the newest release, and only a newer one', async () => {
    answerWith(200, release('1.1.0'))
    await expect(startUpdate({ version: '1.0.5' })).rejects.toThrow(/not the newest release/)
    await expect(startUpdate({ version: '../../etc' })).rejects.toThrow(/look like/)
    answerWith(200, release('1.0.0'))
    await expect(startUpdate({ version: '1.0.0' })).rejects.toThrow(/already runs/)
    expect(createBackup).not.toHaveBeenCalled()
  })

  it('refuses a second update while one runs', async () => {
    answerWith(200, release('1.1.0'))
    callProvisioner.mockResolvedValue({ state: 'running', version: '1.1.0' })
    await expect(startUpdate({ version: '1.1.0' })).rejects.toThrow(/already running/)
  })
})

import { describe, expect, it } from 'vitest'

import { tarOf } from '../cluster/projects.mjs'
import { checkSettingsFiles, hasSettings, textInTar, withSettings } from './storage-settings.mjs'

const reads = [
  'sh',
  '-c',
  'for f in /etc/socket-config/storage.env /etc/socket-config/storage-place.env; do :; done',
]
const base = { Config: { Entrypoint: reads, Image: 'storage:2' } }
const older = {
  Name: '/socket-shop-storage',
  Config: {
    Image: 'storage:1',
    Entrypoint: ['docker-entrypoint.sh'],
    Cmd: ['node', 'server.js'],
    Env: ['SERVICE_KEY=own', 'FILE_SIZE_LIMIT=1'],
    Labels: { 'socket.project': 'shop' },
  },
  HostConfig: { Binds: ['socket-shop-storage-data:/var/lib/storage'], Memory: 5 },
  Mounts: [{ Destination: '/var/lib/storage', Name: 'socket-shop-storage-data' }],
  NetworkSettings: { Networks: { 'socket-default': {}, 'default-project-images': {} } },
}

describe('settings files', () => {
  it('hold plain values only, because the shell reads them', () => {
    expect(checkSettingsFiles({ storage: "A='1'\nB_2='it'\\''s'\n", 'storage-place': '' })).toHaveLength(2)
    for (const storage of ["A='1'", "A=$(id)\n", "A='1'; id\n", "A='it's'\n", "a='1'\n", '\n', 5, null]) {
      expect(() => checkSettingsFiles({ storage })).toThrow(/not valid/)
    }
    expect(() => checkSettingsFiles({ '../storage': '' })).toThrow(/Not a settings file/)
    expect(() => checkSettingsFiles({})).toThrow(/No settings/)
  })

  it('come back out of the archive Docker sends', () => {
    expect(textInTar(tarOf('storage.env', "A='é'\n"))).toBe("A='é'\n")
    expect(textInTar(tarOf('storage.env', ''))).toBe('')
    expect(textInTar(Buffer.alloc(1024))).toBeNull()
  })
})

describe('a Storage service from before projects had settings', () => {
  it('gets the volume and the start command, and keeps the rest', () => {
    expect(hasSettings(older)).toBe(false)
    const { body, networks } = withSettings({ ref: 'shop', existing: older, base, network: 'socket-default' })
    expect(body).toMatchObject({
      Image: 'storage:1',
      Entrypoint: reads,
      Cmd: ['node', 'server.js'],
      Env: ['SERVICE_KEY=own', 'FILE_SIZE_LIMIT=1'],
      HostConfig: {
        Memory: 5,
        Binds: [
          'socket-shop-storage-data:/var/lib/storage',
          'socket-shop-storage-config:/etc/socket-config:ro',
        ],
      },
    })
    expect(networks).toEqual(['default-project-images'])
  })

  it('is left alone on a server whose compose file is too old', () => {
    expect(() =>
      withSettings({ ref: 'shop', existing: older, base: older, network: 'n' })
    ).toThrow(/docker-compose.yml/)
  })
})

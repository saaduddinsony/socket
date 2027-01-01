import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  cloudflareConnection,
  connectCloudflare,
  purgeCloudflare,
  removeCloudflare,
} from './cloudflare'

const ZONE = '0123456789abcdef0123456789abcdef'
const TOKEN = 'cf-token-abcdefghijklmnop'
let folder: string
let calls: Array<{ url: string; method?: string; auth?: string; body?: string }>

const reply = (status: number, json: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => json }) as Response

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-cloudflare-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method,
        auth: (init?.headers as Record<string, string>)?.Authorization,
        body: init?.body as string,
      })
      return reply(200, { success: true, result: { id: ZONE } })
    })
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('the Cloudflare cache of a project', () => {
  it('saves the token but never shows it, and only talks to Cloudflare', async () => {
    const seen = await connectCloudflare('shop', { zone: ZONE, token: TOKEN })
    expect(seen).toMatchObject({ configured: true, zone: ZONE })
    expect(JSON.stringify(seen)).not.toContain(TOKEN)
    // the check went to Cloudflare's own API, with the token as a header
    expect(calls[0].url).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE}`)
    expect(new URL(calls[0].url).host).toBe('api.cloudflare.com')
    expect(calls[0].auth).toBe(`Bearer ${TOKEN}`)
    // it is kept in the file, out of SQL and backups, not handed back
    expect(readFileSync(path.join(folder, '.socket-integrations.json'), 'utf8')).toContain(TOKEN)
  })

  it('refuses a zone id that is not the 32-character id, without asking Cloudflare', async () => {
    await expect(connectCloudflare('shop', { zone: 'my-zone', token: TOKEN })).rejects.toThrow(
      /32-character/
    )
    expect(calls).toHaveLength(0)
  })

  it('explains a token Cloudflare refuses', async () => {
    ;(fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(reply(403, { success: false }))
    await expect(connectCloudflare('shop', { zone: ZONE, token: TOKEN })).rejects.toThrow(
      /Cache Purge/
    )
    expect(cloudflareConnection('shop').configured).toBe(false)
  })

  it('clears the whole cache of the saved zone and records when', async () => {
    await connectCloudflare('shop', { zone: ZONE, token: TOKEN })
    const after = await purgeCloudflare('shop')
    const purge = calls.at(-1)!
    expect(purge.url).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`)
    expect(purge.method).toBe('POST')
    expect(JSON.parse(purge.body!)).toEqual({ purge_everything: true })
    expect(after.purgedAt).toBeTruthy()
    expect(JSON.stringify(after)).not.toContain(TOKEN)
  })

  it('will not purge before it is connected', async () => {
    await expect(purgeCloudflare('shop')).rejects.toThrow(/Connect Cloudflare/)
  })

  it('forgets the token when removed', async () => {
    await connectCloudflare('shop', { zone: ZONE, token: TOKEN })
    expect(removeCloudflare('shop').configured).toBe(false)
    expect(readFileSync(path.join(folder, '.socket-integrations.json'), 'utf8')).not.toContain(
      TOKEN
    )
  })
})

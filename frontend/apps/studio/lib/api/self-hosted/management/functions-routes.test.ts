import { beforeEach, describe, expect, it, vi } from 'vitest'

import { functionsRoutes, readUpload, withImportMap } from './functions-routes'
import type { Context } from './types'

const store = vi.hoisted(() => ({
  createFunction: vi.fn(),
  deleteFunction: vi.fn(),
  deleteSecrets: vi.fn(),
  getFunction: vi.fn(),
  listFunctions: vi.fn(),
  listSecrets: vi.fn(),
  setSecrets: vi.fn(),
  updateFunction: vi.fn(),
}))
vi.mock('../functions/store', () => store)

/** What the CLI sends, written out: the browser stand-in of these tests has another FormData */
const upload = async (metadata: unknown, files: Record<string, string | Uint8Array>) => {
  const part = (disposition: string, content: string | Uint8Array) => [
    Buffer.from(`--part\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n`),
    Buffer.from(content as string),
    Buffer.from('\r\n'),
  ]
  return {
    headers: { 'content-type': 'multipart/form-data; boundary=part' },
    body: Buffer.concat([
      ...part('name="metadata"', JSON.stringify(metadata)),
      ...Object.entries(files).flatMap(([path, content]) =>
        part(`name="file"; filename="${path}"`, content)
      ),
      Buffer.from('--part--\r\n'),
    ]),
  }
}

const row = (values = {}) => ({
  id: '5d1f0c1e-0000-4000-8000-000000000000',
  slug: 'hello',
  name: 'hello',
  verify_jwt: true,
  entrypoint: 'supabase/functions/hello/index.ts',
  version: 3,
  file_count: 1,
  created_at: '2026-12-27T08:00:00Z',
  updated_at: '2026-12-27T09:00:00Z',
  files: { 'supabase/functions/hello/index.ts': 'Deno.serve(() => new Response())' },
  ...values,
})

const call = (method: string, path: string, req: object = {}, params: object = {}) => {
  const route = functionsRoutes.find((item) => item.method === method && item.path.endsWith(path))!
  return route.handle({
    project: { ref: 'acmeshop' },
    params,
    req: { headers: {}, query: {}, ...req },
  } as unknown as Context) as Promise<any>
}

beforeEach(() => vi.resetAllMocks())

describe('deploying a function with the Supabase CLI', () => {
  it('stores the files under the paths they were sent with, and answers in Supabase\'s shape', async () => {
    store.updateFunction.mockResolvedValue(null)
    store.createFunction.mockImplementation(async (_ref, input) =>
      row({ files: input.files, verify_jwt: input.verify_jwt })
    )
    const req = await upload(
      {
        name: 'hello',
        entrypoint_path: 'supabase/functions/hello/index.ts',
        import_map_path: 'supabase/functions/hello/deno.json',
        verify_jwt: false,
      },
      {
        'supabase/functions/hello/index.ts': 'code',
        'supabase/functions/hello/deno.json': '{"imports":{}}',
        './supabase/functions/_shared/cors.ts': 'shared',
      }
    )
    const answer = await call('POST', '/functions/deploy', { ...req, query: { slug: 'hello' } })
    expect(store.createFunction).toHaveBeenCalledWith('acmeshop', {
      slug: 'hello',
      name: 'hello',
      verify_jwt: false,
      entrypoint: 'supabase/functions/hello/index.ts',
      files: {
        'supabase/functions/hello/index.ts': 'code',
        'supabase/functions/hello/deno.json': '{"imports":{}}',
        'supabase/functions/_shared/cors.ts': 'shared',
      },
    })
    expect(answer).toEqual({
      status: 201,
      body: {
        id: '5d1f0c1e-0000-4000-8000-000000000000',
        slug: 'hello',
        name: 'hello',
        status: 'ACTIVE',
        version: 3,
        created_at: Date.parse('2026-12-27T08:00:00Z'),
        updated_at: Date.parse('2026-12-27T09:00:00Z'),
        verify_jwt: false,
        entrypoint_path: 'supabase/functions/hello/index.ts',
        import_map: true,
        import_map_path: 'supabase/functions/hello/deno.json',
      },
    })
  })

  it('makes a deno.json for an import map that has another name', () => {
    const files = {
      'supabase/functions/hello/index.ts': '',
      'supabase/functions/import_map.json': '{}',
    }
    expect(
      withImportMap(files, 'supabase/functions/hello/index.ts', 'supabase/functions/import_map.json')
    ).toEqual({
      ...files,
      'supabase/functions/hello/deno.json': '{"importMap":"../import_map.json"}',
    })
    expect(
      withImportMap({ 'index.ts': '', 'map.json': '' }, 'index.ts', 'map.json')['deno.json']
    ).toBe('{"importMap":"./map.json"}')
    expect(() => withImportMap(files, 'supabase/functions/hello/index.ts', 'gone.json')).toThrow(
      'not among the files'
    )
  })

  it('says how to deploy when a bundle is sent, and refuses a file that is not text', async () => {
    const bundle = {
      headers: { 'content-type': 'application/vnd.denoland.eszip' },
      body: Buffer.from('ESZIP'),
    }
    await expect(readUpload(bundle)).rejects.toThrow('--use-api')
    await expect(call('POST', '/functions', bundle)).rejects.toThrow('--use-api')
    await expect(call('PATCH', '/functions/{slug}', bundle, { slug: 'hello' })).rejects.toThrow(
      '--use-api'
    )
    const picture = await upload({ name: 'hello' }, { 'logo.png': new Uint8Array([0xff, 0xd8]) })
    await expect(readUpload(picture)).rejects.toThrow('not a text file')
  })

  it('gives the files back in the parts that the CLI downloads', async () => {
    store.getFunction.mockResolvedValue(row())
    const { raw } = await call('GET', '/{slug}/body', {}, { slug: 'hello' })
    const read = await readUpload({ headers: { 'content-type': raw.contentType }, body: raw.data })
    expect(read).toEqual({
      metadata: { entrypoint_path: 'supabase/functions/hello/index.ts' },
      files: row().files,
    })
  })

  it('lists secrets by name only', async () => {
    store.listSecrets.mockResolvedValue([{ name: 'KEY', updated_at: '2026-12-27T08:00:00Z' }])
    expect(await call('GET', '/secrets')).toEqual({
      body: [{ name: 'KEY', value: '', updated_at: '2026-12-27T08:00:00.000Z' }],
    })
  })

  it('asks for a token that may read the secret keys before anything changes or code is shown', () => {
    for (const { method, path, needs } of functionsRoutes) {
      const looks = method === 'GET' && !path.endsWith('/body')
      expect(needs, `${method} ${path}`).toBe(looks ? 'projects_read' : 'api_keys_read')
    }
  })
})

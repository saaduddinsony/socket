// The routes for saved queries, with real files. Two projects of different organizations.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMocks, type RequestMethod } from 'node-mocks-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assignSnippets, getUnassignedSnippets } from '../snippets.utils'

const state = vi.hoisted(() => {
  const nodeFs = require('node:fs')
  const nodePath = require('node:path')
  const folder: string = nodeFs.mkdtempSync(nodePath.join(require('node:os').tmpdir(), 'queries-'))
  return {
    folder,
    others: true,
    branchOf: null as string | null,
    role: 3 as number | null,
    here: 3,
  }
})

vi.mock('../snippets.constants', () => ({ SNIPPETS_DIR: state.folder }))
vi.mock('../apiWrapper', () => {
  const wrap = (req: any, res: any, handler: any) => handler(req, res)
  return { default: wrap, apiWrapper: wrap }
})
vi.mock('./metadata', () => ({
  ensureMetadataSchema: vi.fn(),
  getSocketProjectByRef: vi.fn(async (ref: string) => ({
    ref,
    branch_of: ref.startsWith('branch') ? state.branchOf : null,
  })),
}))
vi.mock('./query', () => ({
  executeQuery: vi.fn(async () => ({ data: [{ others: state.others }], error: undefined })),
}))
// Reports are rows and not files, see saved-content.test.ts
vi.mock('./saved-content', () => ({
  isSavedContentType: () => false,
  getSavedContent: vi.fn(async () => undefined),
  deleteSavedContent: vi.fn(async () => []),
}))
vi.mock('./team/request', () => ({
  requireCaller: vi.fn(async () => ({ id: 'person' })),
  roleForProject: vi.fn(async () => state.role),
  requestRole: () => state.here,
  sendError: (res: any, error: any) =>
    res.status(error.status ?? 500).json({ error: { message: error.message } }),
}))

const routes = {
  list: () => import('@/pages/api/platform/projects/[ref]/content/index'),
  count: () => import('@/pages/api/platform/projects/[ref]/content/count'),
  item: () => import('@/pages/api/platform/projects/[ref]/content/item/[id]'),
  folders: () => import('@/pages/api/platform/projects/[ref]/content/folders/index'),
  folder: () => import('@/pages/api/platform/projects/[ref]/content/folders/[id]'),
  unassigned: () => import('@/pages/api/platform/projects/[ref]/content/unassigned'),
}

async function call(
  route: keyof typeof routes,
  method: RequestMethod,
  query: Record<string, string>,
  body?: any
) {
  const { req, res } = createMocks({ method, query, body })
  await (await routes[route]()).default(req as any, res as any)
  const text = res._getData()
  return { status: res._getStatusCode(), body: typeof text === 'string' ? JSON.parse(text) : text }
}

const ID = '11111111-1111-4111-8111-111111111111'
const query = (name: string, sql: string, folder_id: string | null = null) => ({
  id: ID,
  type: 'sql',
  name,
  visibility: 'user',
  folder_id,
  content: { sql, content_id: ID, schema_version: '1.0' },
})
const write = (file: string, text: string) => {
  const target = path.join(state.folder, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text)
}

beforeEach(() => {
  Object.assign(state, { others: true, branchOf: null, role: 3, here: 3 })
  delete (globalThis as any).__socketQueriesAssigned
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  fs.rmSync(state.folder, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('a project and the queries of another one', () => {
  async function shopHasQueries() {
    const folder = (await call('folders', 'POST', { ref: 'shop' }, { name: 'Reports' })).body
    const root = (await call('list', 'PUT', { ref: 'shop' }, query('Orders', 'select 1'))).body
    const inFolder = (
      await call('list', 'PUT', { ref: 'shop' }, query('Income', 'select 2', folder.id))
    ).body
    return { folder, root, inFolder }
  }
  const files = () =>
    fs
      .readdirSync(path.join(state.folder, '.projects/shop'), { recursive: true })
      .map(String)
      .sort()

  it('does not list, find, count or open them', async () => {
    const { folder, root, inFolder } = await shopHasQueries()

    const mine = await call('folders', 'GET', { ref: 'shop' })
    expect(mine.body.data.contents.map((item: any) => item.name)).toEqual(['Orders'])
    expect(mine.body.data.folders.map((item: any) => item.name)).toEqual(['Reports'])

    expect((await call('list', 'GET', { ref: 'clinic' })).body.data).toEqual([])
    expect((await call('list', 'GET', { ref: 'clinic', name: 'income' })).body.data).toEqual([])
    expect((await call('count', 'GET', { ref: 'clinic' })).body.private).toBe(0)
    expect((await call('count', 'GET', { ref: 'clinic', name: 'orders' })).body.count).toBe(0)
    expect((await call('folders', 'GET', { ref: 'clinic' })).body.data).toEqual({
      folders: [],
      contents: [],
    })
    const opened = await call('folder', 'GET', { ref: 'clinic', id: folder.id })
    expect(opened.body.data).toEqual({ folders: [], contents: [] })
    for (const { id } of [root, inFolder]) {
      expect((await call('item', 'GET', { ref: 'clinic', id })).status).toBe(404)
      expect((await call('item', 'GET', { ref: 'shop', id })).status).toBe(200)
    }
  })

  it('shows only the names to people who may not run SQL', async () => {
    const { folder, root } = await shopHasQueries()
    const answers = async () => [
      await call('list', 'GET', { ref: 'shop' }),
      await call('list', 'GET', { ref: 'shop', name: 'income' }),
      await call('folders', 'GET', { ref: 'shop' }),
      await call('folder', 'GET', { ref: 'shop', id: folder.id }),
    ]
    expect(JSON.stringify(await answers()).match(/select/g)).toHaveLength(4)
    state.here = 4
    const seen = JSON.stringify(await answers())
    expect(seen).toMatch(/Orders.*Income/)
    expect(seen).not.toMatch(/select|"sql":|content_id/)
    const opened = await call('item', 'GET', { ref: 'shop', id: root.id })
    expect(opened.status).toBe(403)
    expect(opened.body.message).toMatch(/Developer/)
  })

  it('does not change or delete them', async () => {
    const { folder, root } = await shopHasQueries()
    const before = files()

    expect((await call('list', 'DELETE', { ref: 'clinic', ids: root.id })).status).toBe(500)
    await expect(call('folders', 'DELETE', { ref: 'clinic', ids: folder.id })).rejects.toThrow(
      'not found'
    )
    // Saving under the ID of the other project's query makes one of its own
    await call('list', 'PUT', { ref: 'clinic' }, { ...query('Orders', 'mine'), id: root.id })
    // And not in the other project's folder
    const intoFolder = await call('list', 'PUT', { ref: 'clinic' }, query('X', 'x', folder.id))
    expect(intoFolder.status).toBe(500)

    expect(files()).toEqual(before)
    const unchanged = await call('item', 'GET', { ref: 'shop', id: root.id })
    expect(unchanged.body.content.sql).toBe('select 1')
    const own = await call('item', 'GET', { ref: 'clinic', id: root.id })
    expect(own.body.content.sql).toBe('mine')
  })

  it.each(['../shop', '..', '.projects', 'a/b', ''])('has no project called "%s"', async (ref) => {
    await shopHasQueries()
    expect((await call('list', 'GET', { ref })).status).toBeGreaterThanOrEqual(400)
  })

  it('has no folder that leads out of the project', async () => {
    await expect(call('folders', 'POST', { ref: 'clinic' }, { name: '..' })).rejects.toThrow()
    await expect(call('folders', 'POST', { ref: 'clinic' }, { name: '../shop' })).rejects.toThrow()
  })
})

describe('the queries of a branch', () => {
  beforeEach(async () => {
    await call('list', 'PUT', { ref: 'shop' }, query('Orders', 'select 1'))
    state.branchOf = 'shop'
  })

  it('are those of the project it was made from', async () => {
    const list = await call('list', 'GET', { ref: 'branch-1' })
    expect(list.body.data.map((item: any) => item.name)).toEqual(['Orders'])
  })

  it('ask for the role in that project', async () => {
    state.role = 4
    expect((await call('list', 'GET', { ref: 'branch-1' })).status).toBe(200)
    expect((await call('list', 'PUT', { ref: 'branch-1' }, query('New', 'select 1'))).status).toBe(
      403
    )
    state.role = null
    expect((await call('list', 'GET', { ref: 'branch-1' })).status).toBe(403)
  })
})

describe('queries from before every project had its own', () => {
  beforeEach(() => {
    write('Old.sql', 'select old')
    write('Folder/Inside.sql', 'select inside')
    write('.socket-integrations.json', '{}')
  })

  it('stay out of every project when there are several', async () => {
    expect((await call('list', 'GET', { ref: 'default' })).body.data).toEqual([])
    expect((await call('folders', 'GET', { ref: 'shop' })).body.data.folders).toEqual([])
    const { body } = await call('unassigned', 'GET', { ref: 'shop' })
    expect(body.data.map(({ name, folder, sql }: any) => [folder, name, sql]).sort()).toEqual([
      [null, 'Old', 'select old'],
      ['Folder', 'Inside', 'select inside'],
    ])
  })

  it('go where somebody puts them, and replace nothing there', async () => {
    await call('list', 'PUT', { ref: 'shop' }, query('Old', 'newer'))
    const before = await getUnassignedSnippets()
    const inside = before.find(({ name }) => name === 'Inside')!
    const old = before.find(({ name }) => name === 'Old')!

    expect(
      (await call('unassigned', 'POST', { ref: 'clinic' }, { ids: [inside.id] })).body
    ).toEqual({ moved: 1 })
    expect(await assignSnippets('shop', [old.id])).toBe(1)
    expect(await getUnassignedSnippets()).toEqual([])
    const read = (file: string) => fs.readFileSync(path.join(state.folder, file), 'utf8')
    expect(read('.projects/clinic/Folder/Inside.sql')).toBe('select inside')
    expect(read('.projects/shop/Old.sql')).toBe('newer')
    expect(read('.projects/shop/Old (2).sql')).toBe('select old')
    // What else is in that folder stays
    expect(fs.readdirSync(state.folder).sort()).toEqual(['.projects', '.socket-integrations.json'])
  })

  it('need to be named', async () => {
    expect((await call('unassigned', 'POST', { ref: 'shop' }, {})).status).toBe(400)
    expect(await getUnassignedSnippets()).toHaveLength(2)
  })

  it('go to the first project on a server that has no other', async () => {
    state.others = false
    const { body } = await call('folders', 'GET', { ref: 'default' })
    expect(body.data.contents.map((item: any) => item.name)).toEqual(['Old'])
    expect(body.data.folders.map((item: any) => item.name)).toEqual(['Folder'])
    expect(await getUnassignedSnippets()).toEqual([])
  })
})

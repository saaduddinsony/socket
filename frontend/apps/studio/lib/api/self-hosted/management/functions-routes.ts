// The part of the management API that deploys server functions: what `supabase functions` and
// `supabase secrets` call, and Supabase's own MCP server.
//
// A function runs with the project's service key, and that key opens the same functions at
// /socket/v1/admin. So whatever changes a function or shows its code asks for a token that may
// read the project's secret keys: such a token gains nothing here, and a lesser one stays less.

import crypto from 'node:crypto'
import type { NextApiRequest } from 'next'

import type { AccessTokenPermission } from '../access-tokens'
import {
  createFunction,
  deleteFunction,
  deleteSecrets,
  getFunction,
  listFunctions,
  listSecrets,
  setSecrets,
  updateFunction,
  type FunctionDetail,
  type FunctionInput,
  type FunctionSummary,
} from '../functions/store'
import { FunctionInputError, type FunctionFiles } from '../functions/validate'
import { ManagementError, type Answer, type Context, type Route } from './types'

const CHANGES: AccessTokenPermission = 'api_keys_read'

/** The CLI sends paths from the folder it was started in, on Windows with backslashes. */
const cleanPath = (path: string) =>
  path
    .replace(/^file:\/\//, '')
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')

const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const inFolder = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)
const DENO_CONFIGS = ['deno.json', 'deno.jsonc']

/** From a folder to a file, such as `../import_map.json` */
function relativePath(folder: string, file: string): string {
  const from = folder ? folder.split('/') : []
  const to = file.split('/')
  let shared = 0
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++
  const up = from.slice(shared).map(() => '..')
  return [...(up.length ? up : ['.']), ...to.slice(shared)].join('/')
}

/** The settings file the runtime finds for a function: beside its first file, or further up. */
function denoConfigOf(files: FunctionFiles, entrypoint: string): string | undefined {
  let folder = folderOf(entrypoint)
  for (;;) {
    const found = DENO_CONFIGS.map((name) => inFolder(folder, name)).find((path) => path in files)
    if (found || !folder) return found
    folder = folderOf(folder)
  }
}

/**
 * The runtime reads a deno.json and no import map by another name. So a function that came
 * with one gets a deno.json that points to it, unless it has its own.
 */
export function withImportMap(
  files: FunctionFiles,
  entrypoint: string,
  importMap: string | undefined
): FunctionFiles {
  if (!importMap || DENO_CONFIGS.includes(nameOf(importMap))) return files
  if (!(importMap in files)) {
    throw new ManagementError(400, `The import map "${importMap}" is not among the files`)
  }
  const folder = folderOf(entrypoint)
  if (DENO_CONFIGS.some((name) => inFolder(folder, name) in files)) return files
  return {
    ...files,
    [inFolder(folder, 'deno.json')]: JSON.stringify({ importMap: relativePath(folder, importMap) }),
  }
}

function importMapOf(fn: FunctionDetail): string | undefined {
  const config = denoConfigOf(fn.files, fn.entrypoint)
  if (!config) return undefined
  try {
    const { importMap } = JSON.parse(fn.files[config])
    if (typeof importMap === 'string') {
      const path = new URL(importMap, `file:///${config}`).pathname.slice(1)
      if (path in fn.files) return path
    }
  } catch {
    // Not plain JSON, so it is the settings file itself that is shown
  }
  return config
}

const present = (fn: FunctionSummary, importMap?: string) => ({
  id: fn.id,
  slug: fn.slug,
  name: fn.name,
  status: 'ACTIVE',
  version: fn.version,
  created_at: new Date(fn.created_at).getTime(),
  updated_at: new Date(fn.updated_at).getTime(),
  verify_jwt: fn.verify_jwt,
  entrypoint_path: fn.entrypoint,
  ...(importMap ? { import_map: true, import_map_path: importMap } : { import_map: false }),
})

const presentWhole = (fn: FunctionDetail) => present(fn, importMapOf(fn))

/** Everything these routes refuse says why, in words for the person at the command line. */
async function answering<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof FunctionInputError) throw new ManagementError(400, error.message)
    throw error
  }
}

async function functionOf({ project, params }: Context): Promise<FunctionDetail> {
  const fn = await getFunction(project.ref, params.slug)
  if (!fn) throw new ManagementError(404, `There is no function "${params.slug}"`)
  return fn
}

type Metadata = {
  name?: unknown
  entrypoint_path?: unknown
  import_map_path?: unknown
  verify_jwt?: unknown
}

/** Reads what the CLI uploads: one part `metadata` and one part `file` for every file. */
export async function readUpload(
  req: Pick<NextApiRequest, 'headers' | 'body'>
): Promise<{ metadata: Metadata; files: FunctionFiles }> {
  const type = String(req.headers['content-type'] ?? '')
  if (!/^multipart\/form-data\b/i.test(type) || !Buffer.isBuffer(req.body)) {
    throw new ManagementError(
      400,
      'Send the function as files. With the Supabase CLI: supabase functions deploy --use-api'
    )
  }
  const form = await new Response(new Uint8Array(req.body), { headers: { 'content-type': type } })
    .formData()
    .catch(() => {
      throw new ManagementError(400, 'The upload could not be read')
    })
  const sent = form.get('metadata')
  let metadata: Metadata
  try {
    metadata = JSON.parse(typeof sent === 'string' ? sent : ((await sent?.text()) ?? '{}'))
  } catch {
    throw new ManagementError(400, 'The part "metadata" is not JSON')
  }
  const files: FunctionFiles = {}
  for (const part of form.getAll('file')) {
    if (typeof part === 'string') continue
    const path = cleanPath(part.name)
    try {
      const bytes = await part.arrayBuffer()
      files[path] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw new ManagementError(400, `"${path}" is not a text file. Functions on Socket hold text files only.`)
    }
  }
  return { metadata: metadata ?? {}, files }
}

async function deploy({ req, project }: Context): Promise<Answer> {
  const { metadata, files } = await readUpload(req)
  const slug = typeof req.query.slug === 'string' ? req.query.slug : metadata.name
  const entrypoint = cleanPath(
    typeof metadata.entrypoint_path === 'string' ? metadata.entrypoint_path : 'index.ts'
  )
  const importMap =
    typeof metadata.import_map_path === 'string' && metadata.import_map_path
      ? cleanPath(metadata.import_map_path)
      : undefined
  const input: FunctionInput = {
    name: metadata.name,
    entrypoint,
    files: withImportMap(files, entrypoint, importMap),
    ...(typeof metadata.verify_jwt === 'boolean' ? { verify_jwt: metadata.verify_jwt } : {}),
  }
  // Several functions at once are uploaded one by one and then confirmed in one request
  // (`change` below). Here each one runs from its upload on.
  const fn =
    (typeof slug === 'string' && (await updateFunction(project.ref, slug, input))) ||
    (await createFunction(project.ref, { ...input, slug }))
  return { status: 201, body: presentWhole(fn) }
}

/** The second half of deploying several functions: each is there already, with its settings. */
async function change({ req, project }: Context): Promise<Answer> {
  if (!Array.isArray(req.body)) throw new ManagementError(400, 'Send a list of functions')
  const functions = []
  for (const item of req.body.slice(0, 200)) {
    const slug = String(item?.slug ?? '')
    const fn = await updateFunction(project.ref, slug, {
      name: item?.name,
      verify_jwt: item?.verify_jwt,
    })
    if (!fn) throw new ManagementError(404, `There is no function "${slug}". Deploy it first.`)
    functions.push(presentWhole(fn))
  }
  return { body: { functions } }
}

/**
 * The files of a function, in the parts that `supabase functions download` reads. Paths have
 * only letters, digits and a few signs (isSafeFilePath), so they need no quoting.
 */
async function download(context: Context): Promise<Answer> {
  const fn = await functionOf(context)
  const boundary = `socket-${crypto.randomUUID()}`
  const part = (disposition: string, type: string, content: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\nContent-Type: ${type}\r\n\r\n${content}\r\n`
  const metadata = JSON.stringify({ entrypoint_path: fn.entrypoint })
  const parts = [
    part('name="metadata"', 'application/json', metadata),
    ...Object.entries(fn.files).map(([path, content]) =>
      part(`name="file"; filename="${path}"`, 'text/plain; charset=utf-8', content)
    ),
  ]
  return {
    raw: {
      contentType: `multipart/form-data; boundary=${boundary}`,
      data: Buffer.from(`${parts.join('')}--${boundary}--\r\n`),
    },
  }
}

const list = (context: Context) =>
  listFunctions(context.project.ref).then((rows) => ({ body: rows.map((row) => present(row)) }))

const oneFunction = '/projects/{ref}/functions/{slug}'

const routes: Route[] = [
  { method: 'GET', path: '/projects/{ref}/functions', needs: 'projects_read', handle: list },
  { method: 'PUT', path: '/projects/{ref}/functions', needs: CHANGES, handle: change },
  {
    // The CLI without --use-api: a bundle made for Supabase's own servers
    method: 'POST',
    path: '/projects/{ref}/functions',
    needs: CHANGES,
    handle: async () => {
      throw new ManagementError(
        400,
        'Socket runs a function from its files and takes no bundle. Use: supabase functions deploy --use-api'
      )
    },
  },
  { method: 'POST', path: '/projects/{ref}/functions/deploy', needs: CHANGES, handle: deploy },
  {
    method: 'GET',
    path: oneFunction,
    needs: 'projects_read',
    handle: async (context) => ({ body: presentWhole(await functionOf(context)) }),
  },
  {
    method: 'PATCH',
    path: oneFunction,
    needs: CHANGES,
    handle: async (context) => {
      const { name, verify_jwt } = Buffer.isBuffer(context.req.body) ? {} : (context.req.body ?? {})
      if (name === undefined && verify_jwt === undefined) {
        throw new ManagementError(
          400,
          'Socket runs a function from its files and takes no bundle. Use: supabase functions deploy --use-api'
        )
      }
      const { ref } = context.project
      const fn = await updateFunction(ref, context.params.slug, { name, verify_jwt })
      return { body: presentWhole(fn ?? (await functionOf(context))) }
    },
  },
  {
    method: 'DELETE',
    path: oneFunction,
    needs: CHANGES,
    handle: async (context) => {
      if (!(await deleteFunction(context.project.ref, context.params.slug))) {
        await functionOf(context)
      }
      return { body: {} }
    },
  },
  { method: 'GET', path: `${oneFunction}/body`, needs: CHANGES, handle: download },
  {
    // Names only: a value is never sent back, and neither is its fingerprint
    method: 'GET',
    path: '/projects/{ref}/secrets',
    needs: 'projects_read',
    handle: async ({ project }) => ({
      body: (await listSecrets(project.ref)).map(({ name, updated_at }) => ({
        name,
        value: '',
        updated_at: new Date(updated_at).toISOString(),
      })),
    }),
  },
  {
    method: 'POST',
    path: '/projects/{ref}/secrets',
    needs: CHANGES,
    handle: async ({ req, project }) => {
      await setSecrets(project.ref, req.body)
      return { status: 201, body: {} }
    },
  },
  {
    method: 'DELETE',
    path: '/projects/{ref}/secrets',
    needs: CHANGES,
    handle: async ({ req, project }) => {
      await deleteSecrets(project.ref, req.body)
      return { body: {} }
    },
  },
]

export const functionsRoutes: Route[] = routes.map((route) => ({
  ...route,
  handle: (context) => answering(() => route.handle(context)),
}))

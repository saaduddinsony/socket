// The part of the management API that sets a project up: its API keys, the settings of Auth,
// the Data API and storage, and whether its services answer. The Supabase provider for
// Terraform works through these.
//
// Each answer is what the project runs with. A setting that Socket does not have is refused
// with a sentence when it is sent, so that nothing looks saved that is not.

import crypto from 'node:crypto'

import { grantAllows } from '../access-tokens'
import {
  createApiKey,
  deleteApiKey,
  getApiKeyRow,
  legacyKeysEnabled,
  listApiKeyRows,
  setLegacyKeysEnabled,
  updateApiKey,
  viewOfRow,
  type ApiKeyRow,
} from '../api-keys'
import { tellGateway } from '../api-keys-routes'
import { getAuthConfig, updateAuthConfig, type AuthConfig } from '../auth-config'
import {
  getPostgrestSettings,
  parseSchemaList,
  updatePostgrestSettings,
  type PostgrestSettings,
} from '../postgrest-config'
import { getProjectSetting, setProjectSetting } from '../project-settings'
import { currentStack } from '../project-stack'
import { executeQuery } from '../query'
import { getStorageSettings, updateStorageSettings, type StorageSettings } from '../storage-config'
import { SERVICES, serviceHealth, type ServiceName } from './health'
import { ManagementError, type Answer, type Context, type Route } from './types'

const flag = (value: unknown) => value === 'true' || value === true

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/** Whether this request may see secret keys whole: it has to ask, and the token has to allow it. */
const mayReveal = ({ req, grant, project }: Context) =>
  flag(req.query.reveal) && grantAllows(grant, 'api_keys_read', project.ref)

async function listKeys(context: Context): Promise<Answer> {
  const { grant, project } = context
  const stack = currentStack()
  const secrets = grantAllows(grant, 'api_keys_read', project.ref)
  const key = (name: string, apiKey: string, description: string) => ({
    name,
    api_key: apiKey,
    id: name,
    type: 'legacy',
    description,
  })
  const rows = await listApiKeyRows(project.ref)
  return {
    body: [
      key('anon', stack.anonKey, 'For browsers and apps. Row level security applies.'),
      // The keys that pass every policy are only for a token that was given them
      ...(secrets
        ? [key('service_role', stack.serviceKey, 'For servers only. Passes every policy.')]
        : []),
      ...rows
        .filter((row) => secrets || row.type === 'publishable')
        .map((row) => viewOfRow(row, mayReveal(context))),
    ],
  }
}

async function existingKey({ grant, params, project }: Context): Promise<ApiKeyRow> {
  const row = await getApiKeyRow(project.ref, params.id)
  // A token that may not read secret keys does not learn which ones there are
  if (!row || (row.type === 'secret' && !grantAllows(grant, 'api_keys_read', project.ref))) {
    throw new ManagementError(404, 'There is no such key in this project.')
  }
  return row
}

const keyRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/api-keys',
    needs: 'projects_read',
    whilePaused: true,
    handle: listKeys,
  },
  {
    method: 'POST',
    path: '/projects/{ref}/api-keys',
    needs: 'api_keys_write',
    whilePaused: true,
    handle: async (context) => {
      const { req, project } = context
      const role = req.body?.secret_jwt_template?.role
      if (role !== undefined && role !== 'service_role') {
        throw new ManagementError(400, 'A secret key on Socket acts as service_role only.')
      }
      const row = await createApiKey(project.ref, req.body ?? {})
      try {
        await tellGateway('The key was made')
      } catch {
        // Terraform takes a failure for "nothing was made" and would try the same name again
        await deleteApiKey(project.ref, row.id)
        throw new ManagementError(
          503,
          'The gateway does not answer, so the key was not made. Try again in a minute.'
        )
      }
      // Whoever makes a key sees it once, whole, as in the dashboard
      return { status: 201, body: viewOfRow(row, true) }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}/api-keys/legacy',
    needs: 'projects_read',
    whilePaused: true,
    handle: async ({ project }) => ({
      body: { enabled: await legacyKeysEnabled(project.ref) },
    }),
  },
  {
    method: 'PUT',
    path: '/projects/{ref}/api-keys/legacy',
    needs: 'api_keys_write',
    whilePaused: true,
    handle: async ({ req, project }) => {
      const wanted = req.query.enabled ?? req.body?.enabled
      if (!['true', 'false', true, false].includes(wanted as string)) {
        throw new ManagementError(400, 'Say enabled=true or enabled=false.')
      }
      const enabled = await setLegacyKeysEnabled(project.ref, flag(wanted))
      await tellGateway(
        enabled ? 'The first keys were turned on' : 'The first keys were turned off'
      )
      return { body: { enabled } }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}/api-keys/{id}',
    needs: 'projects_read',
    whilePaused: true,
    handle: async (context) => ({
      body: viewOfRow(await existingKey(context), mayReveal(context)),
    }),
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}/api-keys/{id}',
    needs: 'api_keys_write',
    whilePaused: true,
    handle: async (context) => {
      const { id } = await existingKey(context)
      const { name, description } = context.req.body ?? {}
      const row = await updateApiKey(context.project.ref, id, {
        name,
        description,
      })
      return { body: viewOfRow(row, mayReveal(context)) }
    },
  },
  {
    method: 'DELETE',
    path: '/projects/{ref}/api-keys/{id}',
    needs: 'api_keys_write',
    whilePaused: true,
    handle: async (context) => {
      const { id } = await existingKey(context)
      const row = await deleteApiKey(context.project.ref, id)
      await tellGateway('The key was deleted')
      return { body: viewOfRow(row, false) }
    },
  },
]

// ---------------------------------------------------------------------------
// The Data API
// ---------------------------------------------------------------------------

type SavedPostgrest = PostgrestSettings & {
  /** The two lists as they were sent. A tool that compares text finds what it wrote. */
  written?: { schemas?: string; extraSearchPath?: string }
}

const sameList = (text: string | undefined, list: string[]) =>
  text !== undefined && parseSchemaList(text).join(',') === list.join(',')

async function presentPostgrest(settings: PostgrestSettings) {
  const saved = await getProjectSetting<SavedPostgrest>(currentStack().ref, 'postgrest')
  const text = (written: string | undefined, list: string[]) =>
    sameList(written, list) ? written! : list.join(',')
  return {
    db_schema: text(saved?.written?.schemas, settings.schemas),
    max_rows: settings.maxRows,
    db_extra_search_path: text(saved?.written?.extraSearchPath, settings.extraSearchPath),
    db_pool: null,
    db_pool_acquisition_timeout: null,
    db_pool_max_lifetime: null,
    db_pool_max_idletime: null,
  }
}

const POSTGREST_POOL_KEYS = [
  'db_pool',
  'db_pool_acquisition_timeout',
  'db_pool_max_lifetime',
  'db_pool_max_idletime',
]

const dataApiRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/postgrest',
    needs: 'projects_read',
    handle: async () => ({
      body: await presentPostgrest(await getPostgrestSettings()),
    }),
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}/postgrest',
    needs: 'settings_write',
    handle: async ({ req }) => {
      const body = req.body ?? {}
      const pool = POSTGREST_POOL_KEYS.filter(
        (key) => body[key] !== undefined && body[key] !== null
      )
      if (pool.length > 0) {
        throw new ManagementError(
          400,
          `Socket sizes the Data API's connections itself: leave out ${pool.join(', ')}.`
        )
      }
      const next = await updatePostgrestSettings({
        schemas: body.db_schema,
        extraSearchPath: body.db_extra_search_path,
        maxRows: body.max_rows,
      })
      const asText = (value: unknown) => (typeof value === 'string' ? value : undefined)
      const { ref } = currentStack()
      const before = await getProjectSetting<SavedPostgrest>(ref, 'postgrest')
      await setProjectSetting(ref, 'postgrest', {
        ...next,
        written: {
          schemas: asText(body.db_schema) ?? before?.written?.schemas,
          extraSearchPath: asText(body.db_extra_search_path) ?? before?.written?.extraSearchPath,
        },
      } satisfies SavedPostgrest)
      return { body: await presentPostgrest(next) }
    },
  },
]

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

async function presentStorage(settings: StorageSettings) {
  const { data } = await executeQuery<{ name: string }>({
    query: 'select name from storage.migrations order by id desc limit 1',
    readOnly: true,
  })
  const off = { enabled: false }
  return {
    fileSizeLimit: settings.fileSizeLimit,
    features: {
      imageTransformation: { enabled: settings.imageTransformation },
      s3Protocol: { enabled: settings.s3Protocol },
      purgeCache: off,
      icebergCatalog: {
        ...off,
        maxNamespaces: 0,
        maxTables: 0,
        maxCatalogs: 0,
      },
      vectorBuckets: { ...off, maxBuckets: 0, maxIndexes: 0 },
    },
    capabilities: {
      list_v2: true,
      iceberg_catalog: false,
      object_versioning: false,
    },
    external: { upstreamTarget: 'main' },
    migrationVersion: data?.[0]?.name ?? '',
    databasePoolMode: '',
  }
}

const storageRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/config/storage',
    needs: 'projects_read',
    handle: async () => ({
      body: await presentStorage(await getStorageSettings()),
    }),
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}/config/storage',
    needs: 'settings_write',
    handle: async ({ req }) => {
      const { fileSizeLimit, features = {} } = req.body ?? {}
      const absent = ['icebergCatalog', 'vectorBuckets', 'purgeCache'].filter(
        (name) => features?.[name]?.enabled === true
      )
      if (absent.length > 0) {
        throw new ManagementError(
          400,
          `Not available through this API on Socket: ${absent.join(', ')}. Nothing was saved.`
        )
      }
      const current = await getStorageSettings()
      const wanted = {
        fileSizeLimit,
        imageTransformation: features?.imageTransformation?.enabled,
        s3Protocol: features?.s3Protocol?.enabled,
      }
      const changes = Object.entries(wanted).some(
        ([key, value]) => value !== undefined && value !== current[key as keyof StorageSettings]
      )
      // Saving starts the storage service again, so not without a reason
      return {
        body: await presentStorage(changes ? await updateStorageSettings(wanted) : current),
      }
    },
  },
]

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const AUTH_SECRET = /_(SECRETS?|PASS|AUTH_TOKEN|ACCESS_KEY|API_KEY)$/

/** Settings the hosted API has under a longer name */
const AUTH_NAMES: Record<string, string> = {
  PASSWORD_REQUIRE_REAUTHENTICATION: 'security_update_password_require_reauthentication',
}
const AUTH_KEYS = Object.fromEntries(Object.entries(AUTH_NAMES).map(([key, name]) => [name, key]))

/** In the shape of the API. A secret is never given back: it can only be replaced. */
export function presentAuthConfig(config: AuthConfig): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      AUTH_NAMES[key] ?? key.toLowerCase(),
      value === '' || AUTH_SECRET.test(key) ? null : key === 'SMTP_PORT' ? String(value) : value,
    ])
  )
}

const authRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/config/auth',
    // Mail accounts and client IDs are in here, so seeing the project is not enough
    needs: 'settings_write',
    handle: async () => ({ body: presentAuthConfig(getAuthConfig()) }),
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}/config/auth',
    needs: 'settings_write',
    handle: async ({ req }) => {
      const body = req.body
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ManagementError(400, 'Send the settings to change as a JSON object')
      }
      const updates = Object.fromEntries(
        Object.entries(body).map(([key, value]) => [AUTH_KEYS[key] ?? key.toUpperCase(), value])
      )
      return { body: presentAuthConfig(updateAuthConfig(updates)) }
    },
  },
]

// ---------------------------------------------------------------------------
// What Terraform asks besides
// ---------------------------------------------------------------------------

const samePassword = (a: string, b: string) => {
  const digest = (text: string) => crypto.createHash('sha256').update(text).digest()
  return crypto.timingSafeEqual(digest(a), digest(b))
}

const refused = (method: string, path: string, message: string): Route => ({
  method,
  path: `/projects/{ref}${path}`,
  needs: 'settings_write',
  handle: async () => {
    throw new ManagementError(501, message)
  },
})

/** "Not here" is what lets the provider leave the setting out when it imports a project. */
const absent = (path: string, message: string): Route => ({
  method: 'GET',
  path: `/projects/{ref}${path}`,
  needs: 'projects_read',
  handle: async () => {
    throw new ManagementError(404, message)
  },
})

const POSTGRES_CONFIG =
  'Socket has no database settings behind this API. Set them with SQL, or in docker-compose.yml.'
const SSL =
  'Socket has no SSL enforcement setting. The database is not open to the internet unless you open it, and the pooler accepts outside connections over TLS only.'
const NETWORK =
  'Socket has no network restrictions behind this API. The pooler page in the dashboard limits which addresses may connect.'

const otherRoutes: Route[] = [
  {
    method: 'GET',
    path: '/projects/{ref}/health',
    needs: 'projects_read',
    handle: async ({ req }) => {
      const asked = [req.query.services ?? [...SERVICES]]
        .flat()
        .flatMap((text) => text.split(','))
        .map((text) => text.trim())
        .filter(Boolean)
      const unknown = asked.filter((name) => !(SERVICES as readonly string[]).includes(name))
      if (unknown.length > 0) {
        throw new ManagementError(400, `services must be from: ${SERVICES.join(', ')}`)
      }
      return {
        body: await Promise.all((asked as ServiceName[]).map(serviceHealth)),
      }
    },
  },
  {
    method: 'GET',
    path: '/projects/{ref}/billing/addons',
    needs: 'projects_read',
    whilePaused: true,
    // Nothing is sold here, so nothing is selected
    handle: async () => ({
      body: { selected_addons: [], available_addons: [] },
    }),
  },
  {
    ...refused(
      'PATCH',
      '/billing/addons',
      'Projects on Socket share the server and have no instance size to change.'
    ),
    whilePaused: true,
  },
  {
    method: 'PATCH',
    path: '/projects/{ref}/database/password',
    needs: 'settings_write',
    whilePaused: true,
    handle: async ({ req }) => {
      const password = req.body?.password
      if (typeof password !== 'string' || !password) {
        throw new ManagementError(400, 'password is required')
      }
      // An imported project is sent the password it already has
      if (samePassword(password, currentStack().postgresPassword)) {
        return { body: { message: 'The database already has this password.' } }
      }
      throw new ManagementError(
        501,
        'Socket cannot change the password of a database that exists yet. Leave it as it was.'
      )
    },
  },
  absent('/config/database/postgres', POSTGRES_CONFIG),
  refused('PUT', '/config/database/postgres', POSTGRES_CONFIG),
  absent('/ssl-enforcement', SSL),
  refused('PUT', '/ssl-enforcement', SSL),
  absent('/network-restrictions', NETWORK),
  refused('POST', '/network-restrictions/apply', NETWORK),
]

export const settingsRoutes: Route[] = [
  ...keyRoutes,
  ...dataApiRoutes,
  ...storageRoutes,
  ...authRoutes,
  ...otherRoutes,
]

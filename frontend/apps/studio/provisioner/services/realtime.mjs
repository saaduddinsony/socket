// Realtime: broadcast, presence and table changes over WebSockets.
//
// The Realtime service is built to serve many projects from one process. It keeps a list
// of "tenants", each with its own signing secret and its own database, and picks the
// tenant from the host name of a request. So a project gets Realtime without another
// container: the helper adds a tenant for it, and the gateway sends the project's
// address on under the tenant's host name. A token is checked against the tenant's own
// secret, so a key of one project opens nothing in another.

import { envToMap } from '../spec.mjs'

/** The host name the default Realtime container answers to on the stack's network. */
const REALTIME_HOST = 'realtime-dev.supabase-realtime'
const DEFAULT_TENANT = 'realtime-dev'

/** The limits a tenant has when the default one cannot be read: those the service seeds. */
const SEEDED_LIMITS = {
  max_concurrent_users: 200,
  max_events_per_second: 100,
  max_joins_per_second: 100,
  max_channels_per_client: 100,
}
const COPIED_LIMITS = [
  ...Object.keys(SEEDED_LIMITS),
  'max_bytes_per_second',
  'max_presence_events_per_second',
  'max_payload_size_in_kb',
  'private_only',
  'presence_enabled',
]
const COPIED_SETTINGS = [
  'region',
  'poll_interval_ms',
  'poll_max_changes',
  'poll_max_record_bytes',
  'ssl_enforced',
  'slot_name',
  'publication',
]

const port = (ctx) => envToMap(ctx.base.realtime?.Config?.Env).get('PORT') || '4000'

/**
 * The tenant of a project, as Realtime's management API takes it.
 * @param {object} ctx
 * @param {object | null} template  the default tenant, whose limits a project starts with
 */
export function tenantBody(ctx, template = null) {
  const limits = { ...SEEDED_LIMITS }
  for (const key of COPIED_LIMITS) {
    if (template && template[key] !== undefined && template[key] !== null)
      limits[key] = template[key]
  }
  const from = template?.extensions?.find((item) => item.type === 'postgres_cdc_rls')?.settings
  const settings = {
    region: 'us-east-1',
    poll_interval_ms: 100,
    poll_max_record_bytes: 1048576,
    ssl_enforced: false,
    slot_name: 'supabase_realtime_replication_slot',
    publication: 'supabase_realtime',
  }
  for (const key of COPIED_SETTINGS) {
    if (from && from[key] !== undefined && from[key] !== null) settings[key] = from[key]
  }
  return {
    tenant: {
      name: ctx.ref,
      external_id: ctx.ref,
      // Tokens that name no key are checked with the first, the others with the list
      jwt_secret: ctx.signing?.plainSecret ?? ctx.secrets.jwtSecret,
      ...(ctx.signing ? { jwt_jwks: { keys: ctx.signing.keys } } : {}),
      ...limits,
      extensions: [
        {
          type: 'postgres_cdc_rls',
          settings: {
            ...settings,
            db_host: ctx.dbHost,
            db_port: String(ctx.dbPort),
            db_name: ctx.dbName,
            db_user: 'supabase_admin',
            db_password: ctx.secrets.dbPassword,
          },
        },
      ],
    },
  }
}

/**
 * The first project's settings can start Realtime again at any moment, and it takes a few
 * seconds to answer. A project that is being changed just then waits for it.
 */
async function onceItAnswers(ask, seconds = 60) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    try {
      return await ask()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
  }
}

const admin = (ctx, tools) =>
  `http://${tools.defaultContainer('realtime')}:${port(ctx)}/api/tenants`

export default {
  name: 'realtime',
  label: 'Realtime',
  description: 'Broadcast, presence and live table changes over WebSockets.',
  // Shares the Realtime service that already runs: a few connections, no container
  memoryMb: 0,
  needs: ['realtime'],
  roles: [],
  volumes: [],

  containers() {
    return []
  },

  gateway({ ref, route, cors, keyAuth, hostHeader }) {
    const upstream = `http://${REALTIME_HOST}:4000`
    const tenantHost = hostHeader(`${ref}.supabase-realtime`)
    return [
      route('realtime-ws', `${upstream}/socket`, '/realtime/v1/', [
        cors(),
        keyAuth({ hideKey: false }),
        tenantHost,
      ]),
      // Sending a broadcast over HTTP. The rest of Realtime's /api manages every tenant
      // and is not reachable through a project's address at all.
      route('realtime-broadcast', `${upstream}/api/broadcast`, '/realtime/v1/api/broadcast', [
        cors(),
        keyAuth({ hideKey: false }),
        tenantHost,
      ]),
    ]
  },

  hooks: {
    async after(ctx, tools) {
      const token = await tools.defaultToken()
      const headers = { Authorization: `Bearer ${token}` }
      const template = await onceItAnswers(() =>
        tools.fetchJson('GET', `${admin(ctx, tools)}/${DEFAULT_TENANT}`, undefined, headers)
      ).then(
        (result) => (result.status === 200 ? result.body?.data : null),
        () => null
      )
      const result = await onceItAnswers(() =>
        tools.fetchJson(
          'PUT',
          `${admin(ctx, tools)}/${ctx.ref}`,
          tenantBody(ctx, template),
          headers
        )
      )
      if (result.status >= 300) {
        throw new Error(`Realtime did not take the project (answer ${result.status})`)
      }
    },

    async disable(ctx, tools) {
      const result = await tools.fetchJson('DELETE', `${admin(ctx, tools)}/${ctx.ref}`, undefined, {
        Authorization: `Bearer ${await tools.defaultToken()}`,
      })
      if (result.status >= 300 && result.status !== 404) {
        throw new Error(`Realtime did not let the project go (answer ${result.status})`)
      }
    },

    /** @returns {Promise<{state: string}>} */
    async status(ctx, tools) {
      const result = await tools.fetchJson('GET', `${admin(ctx, tools)}/${ctx.ref}`, undefined, {
        Authorization: `Bearer ${await tools.defaultToken()}`,
      })
      return { state: result.status === 200 ? 'running' : 'off' }
    },
  },
}

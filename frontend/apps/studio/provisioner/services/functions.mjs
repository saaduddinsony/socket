// Server functions: a runtime of the project's own (Supabase's Edge Runtime), which runs the
// TypeScript people write in the dashboard.
//
// It holds no data: code, secrets and schedules are in Socket's own tables, and the runtime
// asks Studio for them through the project's address, with the project's key. The code it
// runs is people's own, so it is kept apart exactly as the default one is: only on the
// network that the gateway shares, without extra privileges, on a read-only filesystem and
// with this project's keys alone.

import { envToMap, networking } from '../spec.mjs'

const PORT = 9000
const SCRIPTS = '/runtime'
const CACHE = '/var/lib/socket-functions'

/** The volume with the runtime's own scripts, which an update of Studio fills again. */
function scriptsVolume(source) {
  const mount = (source.Mounts || []).find((item) => item.Destination === SCRIPTS)
  if (mount?.Type !== 'volume' || !mount.Name) {
    throw new Error('The default functions service has no volume with its scripts to share')
  }
  return mount.Name
}

/** The network that only the gateway and the functions services are on. */
function functionsNetwork(ctx, source) {
  if (ctx.functionsNetwork) return ctx.functionsNetwork
  const names = Object.keys(source.NetworkSettings?.Networks || {})
  const name = names.find((network) => network !== ctx.network)
  if (names.length !== 1 || !name) {
    throw new Error('The default functions service is not on a network of its own')
  }
  return name
}

export default {
  name: 'functions',
  label: 'Server functions',
  description: 'TypeScript that runs on the server, with secrets, schedules and logs.',
  // Measured idle on the runtime of 0.14.0, with one function loaded: about 55 MB
  memoryMb: 60,
  needs: ['functions'],
  roles: ['functions'],
  volumes: ['functions-cache'],

  containers(ctx) {
    const source = ctx.base.functions
    const network = functionsNetwork(ctx, source)
    const env = envToMap(source.Config.Env)
    // The first project's keys can be in a file that only its own service has
    env.delete('SOCKET_KEYS_FILE')
    env.set('SOCKET_PROJECT_REF', ctx.ref)
    env.set('SOCKET_API_URL', ctx.gatewayUrl)
    env.set('SOCKET_PUBLIC_URL', ctx.publicUrl)
    env.set('SOCKET_ANON_KEY', ctx.keys.anonKey)
    env.set('SOCKET_SERVICE_KEY', ctx.keys.serviceKey)
    env.set('SOCKET_JWT_SECRET', ctx.keys.jwtSecret)
    if (ctx.keys.otherSecrets) env.set('SOCKET_OTHER_JWT_SECRETS', ctx.keys.otherSecrets)
    if (ctx.keys.publicKeys) env.set('SOCKET_JWT_PUBLIC_KEYS', ctx.keys.publicKeys)
    return [
      ctx.copy(
        'functions',
        source,
        env,
        {
          NetworkMode: network,
          Binds: [
            `${scriptsVolume(source)}:${SCRIPTS}:ro`,
            // Unpacked functions and downloaded packages. A cache: safe to delete.
            `${ctx.resource('functions-cache')}:${CACHE}`,
          ],
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          ReadonlyRootfs: true,
          Tmpfs: { '/tmp': '' },
          Memory: source.HostConfig?.Memory || 768 * 1024 * 1024,
          PidsLimit: source.HostConfig?.PidsLimit || 512,
          LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        },
        { NetworkingConfig: networking(network, ctx.resource('functions')) }
      ),
    ]
  },

  gateway({ ref, route }) {
    return [
      // No key is asked for here and no cors plugin is added, as for the default project: the
      // runtime checks the token of a function that wants one, and a function answers a
      // browser's preflight itself
      route('functions', `http://socket-${ref}-functions:${PORT}/`, '/functions/v1/', [], {
        readTimeoutSeconds: 160,
      }),
    ]
  },
}

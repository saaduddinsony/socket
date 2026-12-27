// Gives the Storage service of a project made by an older Socket what a new project's has:
// vector buckets and analytics buckets. Pure: server.mjs does what is decided here.

const CATALOG_FOLDER = '/opt/socket'
/** The settings that switch both kinds of bucket on. Everything else stays as the project has it. */
const BUCKET_SETTINGS = /^(VECTOR|ICEBERG|SOCKET_CATALOG)_/

const toMap = (env = []) =>
  new Map(
    env
      .filter((line) => line.indexOf('=') > 0)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  )

const catalogVolume = (info) =>
  (info?.Mounts ?? []).find(
    (mount) => mount.Type === 'volume' && mount.Destination === CATALOG_FOLDER
  )?.Name

/** The name the project's current Storage container has while the new one proves itself. */
export const setAsideName = (name) => `${name}-before`

/**
 * What to create in place of a project's Storage container, or null when it has both kinds
 * of bucket already, or the server itself has them switched off.
 * @param {object} input
 * @param {object} input.existing  `docker inspect` of the project's Storage container
 * @param {object} input.base      `docker inspect` of the default project's
 * @param {string} input.network   the network the default stack shares
 * @returns {{body: object, networks: string[]} | null}  networks: others it is on as well
 */
export function storageUpgrade({ existing, base, network }) {
  const wanted = [...toMap(base.Config.Env)].filter(([key]) => BUCKET_SETTINGS.test(key))
  const env = toMap(existing.Config.Env)
  const volume = catalogVolume(base)
  if (!wanted.length || !volume) return null
  if (catalogVolume(existing) && wanted.every(([key]) => env.has(key))) return null

  for (const [key, value] of wanted) {
    if (env.has(key)) continue
    // Vectors belong in the project's own database, not in the default project's
    const options = value.includes('?') ? value.slice(value.indexOf('?')) : ''
    env.set(key, key === 'VECTOR_DATABASE_URL' ? env.get('DATABASE_URL') + options : value)
  }
  const { Binds, NetworkMode: _mode, ...hostConfig } = existing.HostConfig
  const name = existing.Name.replace(/^\//, '')
  return {
    body: {
      Image: base.Config.Image,
      Env: [...env].map(([key, value]) => `${key}=${value}`),
      Cmd: base.Config.Cmd,
      Entrypoint: base.Config.Entrypoint,
      Healthcheck: base.Config.Healthcheck,
      Labels: existing.Config.Labels,
      HostConfig: {
        ...hostConfig,
        NetworkMode: network,
        Binds: [
          ...(Binds ?? []).filter((bind) => bind.split(':')[1] !== CATALOG_FOLDER),
          `${volume}:${CATALOG_FOLDER}:ro`,
        ],
      },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [name] } } },
    },
    networks: Object.keys(existing.NetworkSettings?.Networks ?? {}).filter(
      (other) => other !== network
    ),
  }
}

// The decisions of an update that need no Docker and no network, so they can be tested alone.

/**
 * The newest updater contract this code understands. A release that needs more is refused.
 * 1: the first updater. 2: going back also restores the AI tables from the backup.
 */
export const UPDATER_CONTRACT = 2

export const DEFAULT_UPDATE_REPO = 'saaduddinsony/socket'
export const KEEP_FILE = 'docker-compose.socket-keep.json'
export const STATE_DIR = '.socket-update'

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/

export function assertVersion(value) {
  if (typeof value !== 'string' || !VERSION.test(value)) {
    throw new Error('The version must look like 1.2.3')
  }
  return value
}

export function assertRepo(value) {
  if (typeof value !== 'string' || !REPO.test(value) || value.includes('..')) {
    throw new Error('The update source must be a GitHub repository such as owner/name')
  }
  return value
}

/** Negative when a is older than b, positive when newer, 0 when equal. Unknown versions are oldest. */
export function compareVersions(a, b) {
  const parts = (value) => {
    const match = VERSION.exec(String(value ?? '').replace(/^v/, ''))
    return match ? match.slice(1).map(Number) : [-1, -1, -1]
  }
  const left = parts(a)
  const right = parts(b)
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

const BACKUP_NAME = /^socket-\d{8}T\d{6}Z-(scheduled|manual)\.dump$/

/** The file name of a backup Studio made, or '' for an update without one. */
export function assertBackupName(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string' || !BACKUP_NAME.test(value)) {
    throw new Error('That is not the name of a Socket backup')
  }
  return value
}

/**
 * Services that change the database for themselves when a newer version starts, and the
 * schemas they own. Their older version does not run on the newer schema, so going back
 * has to put these schemas back from the backup made before the update.
 */
export const MIGRATING_SERVICES = {
  // Vector buckets and the catalog of analytics buckets have rows in two schemas each
  storage: ['storage', 'storage_vectors', 'storage_catalog'],
  realtime: ['realtime', '_realtime'],
  // The AI service and its worker share one image and one schema. The older version
  // refuses to start on a schema a newer one has changed.
  'project-api': ['ai'],
  'project-worker': ['ai'],
}

/** The schemas to restore when going back, from the images before and in the new version. */
export function schemasToRestore({ containers, config }) {
  const schemas = []
  const services = []
  for (const [service, owned] of Object.entries(MIGRATING_SERVICES)) {
    const before = containers.find((container) => container.service === service)?.imageRef
    const after = config.services?.[service]?.image
    if (!before || !after || before === after) continue
    services.push(service)
    for (const schema of owned) if (!schemas.includes(schema)) schemas.push(schema)
  }
  return { services, schemas }
}

/** A comma-separated compose label as a list. */
export function splitList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * The only files a release may bring. Everything else in the install folder, above all the
 * .env file and the data folders, is never written by an update.
 */
export function isBundlePath(path) {
  return (
    path === 'docker-compose.yml' ||
    path === 'volumes/api/kong.yml' ||
    path === '.env.example' ||
    // Scripts an operator runs by hand, next to the compose file. A later release may bring
    // a new one, and this updater must still be able to install it.
    /^[a-z0-9][a-z0-9-]*\.sh$/.test(path) ||
    /^volumes\/db\/[A-Za-z0-9._-]+\.sql$/.test(path)
  )
}

/** Sets KEY=value in the text of a .env file, replacing every earlier line for that key. */
export function setEnvValue(text, key, value) {
  const lines = String(text ?? '').split('\n')
  const kept = lines.filter((line) => !new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line))
  while (kept.length && kept[kept.length - 1] === '') kept.pop()
  kept.push(`${key}=${value}`)
  return `${kept.join('\n')}\n`
}

/**
 * Where releases are read from: the GitHub releases of the repository, or a mirror the
 * operator set (for a fork, or a server that cannot reach GitHub). Both hold, per release,
 * socket-release.json and the files it describes.
 */
export function releaseSource({ repo = DEFAULT_UPDATE_REPO, mirror = '' } = {}) {
  if (mirror) {
    let url
    try {
      url = new URL(mirror)
    } catch {
      throw new Error('SOCKET_UPDATE_MIRROR must be a web address')
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('SOCKET_UPDATE_MIRROR must be a plain http or https address')
    }
    const base = url.href.replace(/\/+$/, '')
    return {
      latest: `${base}/latest/${MANIFEST_NAME}`,
      file: (version, name) => `${base}/v${assertVersion(version)}/${name}`,
    }
  }
  const base = `https://github.com/${assertRepo(repo)}/releases`
  return {
    latest: `${base}/latest/download/${MANIFEST_NAME}`,
    file: (version, name) => `${base}/download/v${assertVersion(version)}/${name}`,
  }
}

export const MANIFEST_NAME = 'socket-release.json'
export const bundleName = (version) => `socket-stack-${assertVersion(version)}.tar.gz`

export function assertManifest(manifest, version) {
  if (!manifest || manifest.version !== version) {
    throw new Error(`The release file does not describe version ${version}`)
  }
  if (
    manifest.bundle?.name !== bundleName(version) ||
    !/^[a-f0-9]{64}$/.test(manifest.bundle?.sha256 ?? '')
  ) {
    throw new Error('The release file has no checksum for its files')
  }
  const needs = Number(manifest.requires?.updater ?? 1)
  if (!Number.isInteger(needs) || needs > UPDATER_CONTRACT) {
    throw new Error(
      `Version ${version} cannot be installed from this version with the button. Follow the manual update steps in its release notes.`
    )
  }
  if (manifest.requires?.manual) {
    throw new Error(
      `Version ${version} needs a manual update. Follow the steps in its release notes.`
    )
  }
  const moved = manifest.moved_mounts ?? []
  if (!Array.isArray(moved) || moved.some((item) => typeof item !== 'string')) {
    throw new Error('The release file is not valid')
  }
  return { ...manifest, moved_mounts: moved }
}

/** The arguments every compose call of one install shares. */
export function composeArgs({ project, workdir, envFiles = [], configFiles, keepFile }) {
  const args = ['-p', project, '--project-directory', workdir]
  for (const file of envFiles) args.push('--env-file', file)
  for (const file of configFiles) args.push('-f', file)
  if (keepFile) args.push('-f', keepFile)
  return args
}

const networkNames = (config, service) =>
  Object.keys(config.services?.[service]?.networks ?? {}).map(
    (key) => config.networks?.[key]?.name ?? key
  )

/**
 * What a hosting panel added to the running services and the new compose file does not have:
 * its routing labels and its networks. Dokploy and Coolify write these into their own copy of
 * the compose file, so a release's file would drop them and take the domain offline.
 *
 * Returns a compose override, or null when there is nothing to keep.
 */
export function keptSettings({ containers, config }) {
  const override = { services: {}, networks: {} }
  const networkKeys = new Map()

  for (const container of containers) {
    const service = config.services?.[container.service]
    if (!service) continue

    const labels = {}
    for (const [key, value] of Object.entries(container.labels ?? {})) {
      if (key.startsWith('com.docker.compose.')) continue
      if (container.imageLabels?.[key] === value) continue
      if (service.labels && key in service.labels) continue
      labels[key] = value
    }

    const known = networkNames(config, container.service)
    const extra = (container.networks ?? []).filter(
      (name) => !known.includes(name) && !['bridge', 'host', 'none'].includes(name)
    )

    if (!Object.keys(labels).length && !extra.length) continue
    const entry = {}
    if (Object.keys(labels).length) entry.labels = labels
    if (extra.length) {
      // Naming one network drops the ones a service has by default, so name them all
      entry.networks = Object.fromEntries(
        Object.keys(service.networks ?? { default: null }).map((key) => [key, {}])
      )
      for (const name of extra) {
        if (!networkKeys.has(name)) networkKeys.set(name, `socket-kept-${networkKeys.size + 1}`)
        const key = networkKeys.get(name)
        entry.networks[key] = {}
        override.networks[key] = { name, external: true }
      }
    }
    override.services[container.service] = entry
  }

  if (!Object.keys(override.services).length) return null
  if (!Object.keys(override.networks).length) delete override.networks
  return override
}

const isAnonymousVolume = (name) => /^[a-f0-9]{64}$/.test(name ?? '')

/**
 * Data mounts that the new compose file would point somewhere else or drop. A service whose
 * data mount moves starts on an empty folder, which looks exactly like lost data, so an update
 * stops on any entry here unless the release itself lists it as moved on purpose.
 */
export function mountChanges({ containers, config, allowed = [] }) {
  const changes = []
  for (const container of containers) {
    const service = config.services?.[container.service]
    if (!service) continue
    const planned = (service.volumes ?? []).map((volume) => ({
      target: volume.target,
      source:
        volume.type === 'volume'
          ? (config.volumes?.[volume.source]?.name ?? volume.source)
          : volume.source,
    }))
    for (const mount of container.mounts ?? []) {
      if (mount.Type !== 'volume' && mount.Type !== 'bind') continue
      if (mount.Type === 'volume' && isAnonymousVolume(mount.Name)) continue
      const from = mount.Type === 'volume' ? mount.Name : mount.Source
      const next = planned.find((item) => item.target === mount.Destination)
      if (next && next.source === from) continue
      if (allowed.includes(`${container.service}:${mount.Destination}`)) continue
      changes.push({
        service: container.service,
        target: mount.Destination,
        from,
        to: next?.source ?? null,
      })
    }
  }
  return changes
}

export function describeMountChanges(changes) {
  return changes
    .map(
      ({ service, target, from, to }) =>
        `${service} keeps ${target} in ${from}, the new version ${to ? `would use ${to}` : 'has no place for it'}`
    )
    .join('; ')
}

/** The progress lines an updater wrote, oldest first. Other output is ignored. */
export function parseProgress(text) {
  const entries = []
  for (const line of String(text ?? '').split('\n')) {
    const start = line.indexOf('{"socketUpdate"')
    if (start === -1) continue
    try {
      entries.push(JSON.parse(line.slice(start)).socketUpdate)
    } catch {
      // A line cut in half by the log reader
    }
  }
  return entries
}

/**
 * What the helper reports about an update, from the updater container and its log.
 * @param info The container as Docker describes it, or null when there is none
 */
export function updateStatus(info, logText) {
  if (!info) return { state: 'idle' }
  const env = Object.fromEntries(
    (info.Config?.Env ?? []).map((item) => {
      const at = item.indexOf('=')
      return [item.slice(0, at), item.slice(at + 1)]
    })
  )
  const entries = parseProgress(logText)
  const last = entries[entries.length - 1]
  const running = !!info.State?.Running
  const failed = !running && info.State?.ExitCode !== 0
  return {
    state: running ? 'running' : failed ? 'failed' : 'done',
    version: env.SOCKET_UPDATE_VERSION ?? null,
    from: env.SOCKET_UPDATE_FROM || null,
    step: last?.step ?? 'Starting',
    steps: entries.map((entry) => ({ step: entry.step, at: entry.at })),
    error: failed
      ? (last?.error ?? 'The updater stopped before it finished. The install was not checked.')
      : null,
    rolledBack: failed ? (last?.rolledBack ?? null) : null,
    startedAt: info.State?.StartedAt ?? null,
    finishedAt: running ? null : (info.State?.FinishedAt ?? null),
  }
}

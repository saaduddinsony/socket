// What a project's connection pooler is made of. Pure functions: no Docker, no network.
//
// The pooler is one small container per project, started only when someone turns it on.
// It runs PgBouncer from the same image as this helper (pooler.sh), so it needs no download
// and follows Socket's version. It is not part of docker-compose.yml: a redeploy or an update
// never creates it and never changes which ports it publishes. Its settings live on the
// container itself, as a label, so the container is the only place that says whether a port
// is open. If the container is gone, the pooler is off and nothing is published.

export const POOLER_LABEL = 'socket.pooler'
export const POOLER_SCRIPT = '/app/apps/studio/provisioner/pooler.sh'
export const POOLER_CERT_DIR = '/var/lib/socket-pooler'
/** Ports inside the container. Outside ports are chosen in the settings. */
export const POOLER_PORTS = { transaction: 6543, session: 5432 }

export const POOLER_DEFAULTS = {
  poolSize: 15,
  maxClients: 200,
  outside: false,
  transactionPort: 6543,
  sessionPort: 6432,
  allowed: [],
  hosts: [],
}

const REF = /^[a-z][a-z0-9]{3,39}$/

export function assertPoolerRef(ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) {
    throw new Error(
      'A project ref has 4 to 40 lowercase letters and digits and starts with a letter'
    )
  }
  return ref
}

/** @param {string} ref  `default` for the project Socket was installed with */
export function poolerNames(ref, defaultPrefix = 'default-') {
  assertPoolerRef(ref)
  return {
    container: `socket-${ref}-pooler`,
    volume: `socket-${ref}-pooler-certs`,
    db: ref === 'default' ? `${defaultPrefix}db` : `socket-${ref}-db`,
  }
}

function wholeNumber(name, value, min, max) {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`)
  }
  return number
}

/**
 * An IPv4 address or range, written back in its plain form (`203.0.113.7` becomes
 * `203.0.113.7/32`, `10.1.2.3/8` becomes `10.0.0.0/8`). IPv6 is refused: the outside
 * ports are opened for IPv4 only, so an IPv6 entry could never match.
 */
export function normalizeRange(value) {
  const text = String(value ?? '').trim()
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(text)
  if (!match) {
    throw new Error(
      `"${text.slice(0, 60)}" is not an IPv4 address or range. Write it like 203.0.113.7 or 203.0.113.0/24.`
    )
  }
  const parts = match.slice(1, 5).map(Number)
  const bits = match[5] === undefined ? 32 : Number(match[5])
  if (parts.some((part) => part > 255) || bits > 32) {
    throw new Error(`"${text}" is not an IPv4 address or range`)
  }
  const address = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  const network = (address & mask) >>> 0
  return `${network >>> 24}.${(network >>> 16) & 255}.${(network >>> 8) & 255}.${network & 255}/${bits}`
}

function normalizeHost(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(text)) {
    throw new Error(`"${text.slice(0, 60)}" is not a host name or IPv4 address`)
  }
  return text
}

/**
 * Checks settings and fills in what is missing. Outside access is off unless asked for,
 * and it cannot be on with an empty list: "everyone" has to be written out as 0.0.0.0/0.
 */
export function normalizePoolerSettings(input = {}) {
  const value = { ...POOLER_DEFAULTS, ...(input && typeof input === 'object' ? input : {}) }
  const settings = {
    poolSize: wholeNumber('The pool size', value.poolSize, 1, 500),
    maxClients: wholeNumber('The number of client connections', value.maxClients, 10, 10000),
    outside: value.outside === true,
    transactionPort: wholeNumber('The transaction port', value.transactionPort, 1024, 65535),
    sessionPort: wholeNumber('The session port', value.sessionPort, 1024, 65535),
    allowed: [],
    hosts: [],
  }
  if (settings.transactionPort === settings.sessionPort) {
    throw new Error('The transaction port and the session port must be different')
  }
  if (!Array.isArray(value.allowed) || !Array.isArray(value.hosts)) {
    throw new Error('The allowed addresses and the host names must be lists')
  }
  if (value.allowed.length > 100) throw new Error('At most 100 allowed addresses')
  if (value.hosts.length > 10) throw new Error('At most 10 host names')
  settings.allowed = [...new Set(value.allowed.map(normalizeRange))]
  settings.hosts = [...new Set(value.hosts.map(normalizeHost))]
  if (settings.outside && settings.allowed.length === 0) {
    throw new Error(
      'Outside access needs at least one allowed address. To let every address in, add 0.0.0.0/0.'
    )
  }
  return settings
}

/** The settings a pooler container was started with, or null when it is not a pooler. */
export function poolerSettingsOf(info) {
  const raw = info?.Config?.Labels?.[POOLER_LABEL]
  if (!raw) return null
  try {
    return normalizePoolerSettings(JSON.parse(raw))
  } catch {
    return null
  }
}

/** The host ports a container really publishes, read from Docker and not from its label. */
export function publishedPorts(info) {
  const bindings = info?.HostConfig?.PortBindings || {}
  const port = (inside) => {
    const binding = (bindings[`${inside}/tcp`] || [])[0]
    return binding?.HostPort ? Number(binding.HostPort) : null
  }
  return { transaction: port(POOLER_PORTS.transaction), session: port(POOLER_PORTS.session) }
}

function envValue(info, name) {
  for (const line of info?.Config?.Env || []) {
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1)
  }
  return ''
}

/** The IPv4 subnets and gateway addresses of a Docker network, from `docker network inspect`. */
export function networkRanges(network) {
  const subnets = []
  const gateways = []
  for (const config of network?.IPAM?.Config || []) {
    if (typeof config.Subnet === 'string' && /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(config.Subnet)) {
      subnets.push(normalizeRange(config.Subnet))
      if (typeof config.Gateway === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(config.Gateway)) {
        gateways.push(config.Gateway)
      }
    }
  }
  return { subnets, gateways }
}

/**
 * @param {object} input
 * @param {string} input.ref
 * @param {string} input.image  the image this helper runs from
 * @param {object} input.db  `docker inspect` of the project's database container
 * @param {string} input.networkName  the network the database is on
 * @param {object} input.network  `docker network inspect` of that network
 * @param {object} input.settings  as returned by normalizePoolerSettings
 * @param {string} [input.defaultPrefix]
 */
export function buildPoolerContainer({
  ref,
  image,
  db,
  networkName,
  network,
  settings,
  defaultPrefix,
}) {
  const names = poolerNames(ref, defaultPrefix)
  const checked = normalizePoolerSettings(settings)
  const password = envValue(db, 'POSTGRES_PASSWORD')
  if (!password) throw new Error('The database container has no POSTGRES_PASSWORD set')
  const { subnets, gateways } = networkRanges(network)
  if (!subnets.length || !gateways.length) {
    // Without them the pooler could not tell a container from a caller whose address Docker hid
    throw new Error(`The addresses of the Docker network ${networkName} could not be read`)
  }

  const env = [
    `POOLER_PROJECT=${ref}`,
    `POOLER_DB_HOST=${names.db}`,
    'POOLER_DB_PORT=5432',
    `POOLER_AUTH_PASSWORD=${password}`,
    `POOLER_POOL_SIZE=${checked.poolSize}`,
    `POOLER_MAX_CLIENTS=${checked.maxClients}`,
    `POOLER_INTERNAL_SUBNETS=${subnets.join(' ')}`,
    `POOLER_GATEWAYS=${gateways.join(' ')}`,
    `POOLER_PUBLIC=${checked.outside ? 'on' : 'off'}`,
    `POOLER_ALLOWED=${checked.outside ? checked.allowed.join(' ') : ''}`,
    `POOLER_CERT_HOSTS=${checked.hosts.join(',')}`,
    `POOLER_CERT_DIR=${POOLER_CERT_DIR}`,
  ]

  const hostConfig = {
    NetworkMode: networkName,
    RestartPolicy: { Name: 'unless-stopped' },
    Binds: [`${names.volume}:${POOLER_CERT_DIR}`],
    Memory: 96 * 1024 * 1024,
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges:true'],
    ReadonlyRootfs: true,
    Tmpfs: { '/tmp': 'rw,nosuid,size=16m,mode=1777' },
  }
  const body = {
    Image: image,
    Entrypoint: ['sh', POOLER_SCRIPT],
    Cmd: [],
    Env: env,
    WorkingDir: '/tmp',
    Labels: {
      'socket.project': ref,
      'socket.role': 'pooler',
      [POOLER_LABEL]: JSON.stringify(checked),
    },
    Healthcheck: {
      Test: [
        'CMD-SHELL',
        `pg_isready -h 127.0.0.1 -p ${POOLER_PORTS.transaction} && pg_isready -h 127.0.0.1 -p ${POOLER_PORTS.session}`,
      ],
      Interval: 10e9,
      Timeout: 5e9,
      Retries: 3,
      StartPeriod: 5e9,
      StartInterval: 1e9,
    },
    HostConfig: hostConfig,
    NetworkingConfig: { EndpointsConfig: { [networkName]: { Aliases: [names.container] } } },
  }

  // A port reaches the outside only here, and only when outside access is on.
  // IPv4 only: over IPv6 Docker hands connections on from its own address, and the
  // pooler refuses those because the caller's real address is lost.
  if (checked.outside) {
    body.ExposedPorts = {
      [`${POOLER_PORTS.transaction}/tcp`]: {},
      [`${POOLER_PORTS.session}/tcp`]: {},
    }
    hostConfig.PortBindings = {
      [`${POOLER_PORTS.transaction}/tcp`]: [
        { HostIp: '0.0.0.0', HostPort: String(checked.transactionPort) },
      ],
      [`${POOLER_PORTS.session}/tcp`]: [
        { HostIp: '0.0.0.0', HostPort: String(checked.sessionPort) },
      ],
    }
  }
  return { name: names.container, volume: names.volume, body }
}

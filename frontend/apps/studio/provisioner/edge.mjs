// Custom domains need something on ports 80 and 443 that answers for the domain and holds
// its certificate. Which program that is depends on how Socket was installed:
//
//   traefik  A deploy platform's Traefik owns the ports (Dokploy, Coolify). Socket starts a
//            small forwarder container whose labels ask Traefik to route the domains to the
//            gateway and to get their certificates.
//   own      Nothing owns the ports. Socket starts its own edge, which gets a certificate
//            for a domain the first time it is asked for one, after asking Studio whether
//            the domain belongs to a project.
//   platform Another program owns the ports and takes no orders from containers (OpenShip's
//            edge, or the operator's own nginx). The domain is added there by hand; Socket
//            still routes it and checks it.
//
// Pure functions first, so they can be tested without Docker.

export const EDGE_IMAGE = 'caddy:2.11.9-alpine'
export const EDGE_ROLE_LABEL = 'socket.edge'
/** The gateway answers here, on every custom domain, with a value only this server knows. */
export const DOMAIN_CHECK_PATH = '/.well-known/socket-domain-check'

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export function assertDomain(value) {
  if (typeof value !== 'string' || !DOMAIN.test(value)) {
    throw new Error(`"${String(value).slice(0, 80)}" is not a domain name`)
  }
  return value
}

/** A name Traefik accepts in a label key. */
const NAME = /^[A-Za-z0-9_-]{1,64}$/

/**
 * What kind of edge this server has.
 *
 * @param {{name: string, image: string, labels: Record<string,string>, networks: string[], ports: number[]}[]} containers
 *        every container on the server
 * @param {{networks: string[], labels: Record<string,string>}} gateway the gateway container
 */
export function detectEdge(containers, gateway) {
  const shares = (container) => container.networks.some((name) => gateway.networks.includes(name))
  const traefik = containers.find(
    (container) => /(^|\/)traefik(:|@|$)/.test(container.image) && shares(container)
  )
  if (traefik) {
    const network = traefik.networks.find((name) => gateway.networks.includes(name))
    return { kind: 'traefik', proxy: traefik.name, network, ...traefikNames(containers, gateway) }
  }
  const owner = containers.find(
    (container) =>
      container.labels[EDGE_ROLE_LABEL] === undefined &&
      (container.ports.includes(443) || container.ports.includes(80))
  )
  if (owner) {
    const openship = /^openship-/.test(owner.name)
    return { kind: 'platform', proxy: owner.name, platform: openship ? 'openship' : 'other' }
  }
  return { kind: 'own' }
}

/**
 * The names Traefik was set up with: its HTTPS entry point and its certificate resolver.
 * Read from the labels the platform wrote for the main domain, so the custom domains get
 * their certificates the same way. The defaults are what Dokploy and Coolify use.
 */
export function traefikNames(containers, gateway) {
  const labelSets = [gateway.labels, ...containers.map((container) => container.labels)]
  let certResolver = ''
  let entrypoint = ''
  for (const labels of labelSets) {
    for (const [key, value] of Object.entries(labels ?? {})) {
      if (!/^traefik\.http\.routers\./.test(key)) continue
      if (!certResolver && /\.tls\.certresolver$/.test(key) && NAME.test(value)) {
        certResolver = value
        // The entry point of the same router is the one that serves HTTPS
        const router = key.replace(/\.tls\.certresolver$/, '')
        const points = labels[`${router}.entrypoints`]
        if (points && NAME.test(points.split(',')[0].trim())) entrypoint = points.split(',')[0].trim()
      }
    }
    if (certResolver) break
  }
  return {
    certResolver: certResolver || 'letsencrypt',
    entrypoint: entrypoint || (hasCoolifyProxy(containers) ? 'https' : 'websecure'),
    webEntrypoint: hasCoolifyProxy(containers) ? 'http' : 'web',
  }
}

const hasCoolifyProxy = (containers) =>
  containers.some((container) => container.name === 'coolify-proxy')

/** The labels that make Traefik route the domains to the forwarder and get certificates. */
export function traefikLabels(domains, { network, certResolver, entrypoint, webEntrypoint }) {
  const hosts = domains.map(assertDomain)
  for (const name of [certResolver, entrypoint, webEntrypoint]) {
    if (!NAME.test(name)) throw new Error('The proxy uses a name Socket cannot write in a label')
  }
  if (!hosts.length) return {}
  const rule = hosts.map((host) => `Host(\`${host}\`)`).join(' || ')
  return {
    'traefik.enable': 'true',
    'traefik.docker.network': network,
    'traefik.http.services.socket-domains.loadbalancer.server.port': '8000',
    'traefik.http.routers.socket-domains.rule': rule,
    'traefik.http.routers.socket-domains.entrypoints': entrypoint,
    'traefik.http.routers.socket-domains.tls': 'true',
    'traefik.http.routers.socket-domains.tls.certresolver': certResolver,
    'traefik.http.routers.socket-domains.service': 'socket-domains',
    // Plain HTTP is sent on to HTTPS; the certificate check itself is answered by Traefik
    'traefik.http.routers.socket-domains-web.rule': rule,
    'traefik.http.routers.socket-domains-web.entrypoints': webEntrypoint,
    'traefik.http.routers.socket-domains-web.middlewares': 'socket-domains-https',
    'traefik.http.routers.socket-domains-web.service': 'socket-domains',
    'traefik.http.middlewares.socket-domains-https.redirectscheme.scheme': 'https',
    'traefik.http.middlewares.socket-domains-https.redirectscheme.permanent': 'true',
  }
}

const URL_SAFE = /^https?:\/\/[A-Za-z0-9._:/-]+$/

/** The forwarder behind Traefik: plain HTTP in, the gateway out. */
export function forwarderCaddyfile(gatewayHost) {
  // Traefik in front already says which address and protocol the caller used: keep its word
  return `{
	admin off
	auto_https off
	servers {
		trusted_proxies static private_ranges
	}
}
:8000 {
	reverse_proxy ${gatewayHost}:8000
}
`
}

/**
 * Socket's own edge. It holds no list of domains: for a name it has no certificate for, it
 * asks Studio, and gets one only when Studio knows the domain and saw it point here.
 */
export function ownEdgeCaddyfile({ gatewayHost, askUrl, acmeCa = '', acmeCaRoot = '', email = '' }) {
  for (const value of [askUrl, acmeCa].filter(Boolean)) {
    if (!URL_SAFE.test(value)) throw new Error('An address in the edge settings is not valid')
  }
  if (acmeCaRoot && !/^\/[A-Za-z0-9._/-]+$/.test(acmeCaRoot)) {
    throw new Error('The certificate authority file is not a valid path')
  }
  if (email && !/^[^\s@{}]+@[^\s@{}]+$/.test(email)) throw new Error('The email is not valid')
  const options = [
    '\tadmin off',
    `\ton_demand_tls {\n\t\task ${askUrl}\n\t}`,
    email && `\temail ${email}`,
    acmeCa && `\tacme_ca ${acmeCa}`,
    acmeCaRoot && `\tacme_ca_root ${acmeCaRoot}`,
  ].filter(Boolean)
  return `{
${options.join('\n')}
}
https:// {
	tls {
		on_demand
	}
	reverse_proxy ${gatewayHost}:8000
}
http:// {
	# Studio looks here to see whether a domain arrives, before it has a certificate
	handle ${DOMAIN_CHECK_PATH} {
		reverse_proxy ${gatewayHost}:8000
	}
	handle {
		redir https://{host}{uri} permanent
	}
}
`
}

/**
 * The container Socket runs for its custom domains, or null when none is needed.
 *
 * @param {object} input
 * @param {ReturnType<typeof detectEdge>} input.edge
 * @param {string[]} input.domains domains that Studio saw pointing at this server
 * @param {boolean} [input.standby] domains exist that do not point here yet. Socket's own edge
 *        runs for those too, so that Studio can see them arrive; it gets them no certificate.
 * @param {string} input.prefix name prefix of the default stack ("default-")
 * @param {string} input.stackNetwork the network of the default stack
 * @param {NodeJS.ProcessEnv} input.env
 */
export function edgeContainer({ edge, domains, standby = false, prefix, stackNetwork, env = {} }) {
  const hosts = [...new Set(domains.map(assertDomain))].sort()
  if (edge.kind === 'platform') return null
  if (!hosts.length && !(standby && edge.kind === 'own')) return null
  const image = env.SOCKET_EDGE_IMAGE || EDGE_IMAGE
  const gatewayHost = `${prefix}kong`
  const name = `${prefix}edge`
  const common = {
    Image: image,
    Entrypoint: ['sh', '-c'],
    Cmd: [
      'printf %s "$SOCKET_EDGE_CONFIG" > /tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile --adapter caddyfile',
    ],
  }
  const hostConfig = {
    RestartPolicy: { Name: 'unless-stopped' },
    SecurityOpt: ['no-new-privileges:true'],
    CapDrop: ['ALL'],
    // Small on purpose: it only passes requests on
    Memory: 128 * 1024 * 1024,
    LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '2' } },
  }

  if (edge.kind === 'traefik') {
    return {
      name,
      // Traefik's network first: that is where it must be reached
      networks: [...new Set([edge.network, stackNetwork])],
      body: {
        ...common,
        Env: [`SOCKET_EDGE_CONFIG=${forwarderCaddyfile(gatewayHost)}`],
        Labels: { [EDGE_ROLE_LABEL]: 'forwarder', ...traefikLabels(hosts, edge) },
        HostConfig: hostConfig,
      },
    }
  }

  const studioUrl = (env.SOCKET_EDGE_ASK_URL || `http://${prefix}studio:3001`).replace(/\/+$/, '')
  const caRoot = env.SOCKET_EDGE_ACME_CA_ROOT || ''
  const httpPort = portOf(env.SOCKET_EDGE_HTTP_PORT, 80)
  const httpsPort = portOf(env.SOCKET_EDGE_HTTPS_PORT, 443)
  return {
    name,
    networks: [stackNetwork],
    body: {
      ...common,
      Env: [
        `SOCKET_EDGE_CONFIG=${ownEdgeCaddyfile({
          gatewayHost,
          askUrl: `${studioUrl}/api/self-hosted/domain-ask`,
          acmeCa: env.SOCKET_EDGE_ACME_CA || '',
          acmeCaRoot: caRoot,
          email: env.SOCKET_EDGE_EMAIL || '',
        })}`,
      ],
      // The list of domains is not part of the settings: adding one does not restart the edge
      Labels: { [EDGE_ROLE_LABEL]: 'own' },
      ExposedPorts: { '80/tcp': {}, '443/tcp': {}, '443/udp': {} },
      HostConfig: {
        ...hostConfig,
        // Ports below 1024
        CapAdd: ['NET_BIND_SERVICE'],
        // Certificates and the account they were asked with. Losing the volume only means
        // they are asked for again.
        Binds: [
          `${prefix.replace(/-$/, '')}_edge-data:/data`,
          ...(caRoot ? [`${caRoot}:${caRoot}:ro`] : []),
        ],
        PortBindings: {
          '80/tcp': [{ HostPort: String(httpPort) }],
          '443/tcp': [{ HostPort: String(httpsPort) }],
          '443/udp': [{ HostPort: String(httpsPort) }],
        },
      },
    },
  }
}

function portOf(value, fallback) {
  const port = Number(value || fallback)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('A port is not valid')
  return port
}

/** Whether the running container already is what `edgeContainer` describes. */
export function sameEdge(info, wanted) {
  if (!info || !wanted) return false
  const labels = info.Config?.Labels ?? {}
  const wantedLabels = wanted.body.Labels
  const relevant = Object.keys(labels).filter(
    (key) => key === EDGE_ROLE_LABEL || key.startsWith('traefik.')
  )
  if (relevant.length !== Object.keys(wantedLabels).length) return false
  if (relevant.some((key) => labels[key] !== wantedLabels[key])) return false
  if (info.Config?.Image !== wanted.body.Image) return false
  const config = (info.Config?.Env ?? []).find((line) => line.startsWith('SOCKET_EDGE_CONFIG='))
  return config === wanted.body.Env[0]
}

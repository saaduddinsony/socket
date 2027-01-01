// Starts, replaces and removes the container that serves custom domains. See edge.mjs.

import { docker, dockerRaw, inspectContainer } from './docker.mjs'
import { detectEdge, EDGE_ROLE_LABEL, edgeContainer, sameEdge } from './edge.mjs'

const PORT_TAKEN = /port is already allocated|address already in use|bind: /i

async function listContainers() {
  const { data } = await docker('GET', '/containers/json')
  return (data ?? []).map((container) => ({
    name: String(container.Names?.[0] ?? '').replace(/^\//, ''),
    image: String(container.Image ?? ''),
    labels: container.Labels ?? {},
    networks: Object.keys(container.NetworkSettings?.Networks ?? {}),
    // Only ports that are open on the server itself
    ports: (container.Ports ?? [])
      .filter((port) => port.PublicPort && port.Type === 'tcp')
      .map((port) => port.PublicPort),
  }))
}

async function ensureImage(image) {
  const { status } = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
    allow: [404],
  })
  if (status !== 404) return
  const at = image.lastIndexOf(':')
  const [name, tag] = at > image.lastIndexOf('/') ? [image.slice(0, at), image.slice(at + 1)] : [image, 'latest']
  const pull = await dockerRaw(
    'POST',
    `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag)}`
  )
  const text = pull.body.toString('utf8')
  if (pull.status >= 400 || /"error"/.test(text.slice(-2000))) {
    throw new Error(`The image ${image} could not be downloaded`)
  }
}

async function ensureVolume(name) {
  const { status } = await docker('GET', `/volumes/${name}`, undefined, { allow: [404] })
  if (status === 404) {
    await docker('POST', '/volumes/create', { Name: name, Labels: { [EDGE_ROLE_LABEL]: 'data' } })
  }
}

function describe(edge, info, extra = {}) {
  return {
    kind: edge.kind,
    proxy: edge.proxy ?? null,
    platform: edge.platform ?? null,
    container: info
      ? { name: String(info.Name ?? '').replace(/^\//, ''), running: !!info.State?.Running }
      : null,
    ...extra,
  }
}

/**
 * Brings the edge container in line with the domains. Called with the same list again
 * it changes nothing.
 *
 * @param {{prefix: string, gateway: string, stackNetwork: string, domains: string[], standby?: boolean, env?: NodeJS.ProcessEnv}} input
 */
export async function syncEdge({
  prefix,
  gateway,
  stackNetwork,
  domains,
  standby = false,
  env = process.env,
}) {
  const name = `${prefix}edge`
  const containers = await listContainers()
  const gatewayInfo = containers.find((container) => container.name === gateway)
  if (!gatewayInfo) throw new Error(`The gateway container (${gateway}) is not running`)
  // A platform attaches its proxy to the service that has the main domain. That is the
  // gateway, or Studio on an older setup.
  const studio = containers.find((container) => container.name === `${prefix}studio`)
  const reachable = {
    networks: [...new Set([...gatewayInfo.networks, ...(studio?.networks ?? [])])],
    labels: { ...(studio?.labels ?? {}), ...gatewayInfo.labels },
  }
  const edge = detectEdge(
    containers.filter((container) => container.name !== name),
    reachable
  )
  const wanted = edgeContainer({
    edge,
    domains,
    standby,
    prefix,
    stackNetwork,
    env,
  })
  const current = await inspectContainer(name)

  if (!wanted) {
    if (current) await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
    return describe(edge, null)
  }
  if (current?.State?.Running && sameEdge(current, wanted)) return describe(edge, current)

  await ensureImage(wanted.body.Image)
  for (const bind of wanted.body.HostConfig.Binds ?? []) {
    const source = bind.split(':')[0]
    if (!source.startsWith('/')) await ensureVolume(source)
  }
  if (current) await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
  const [first, ...others] = wanted.networks
  await docker('POST', `/containers/create?name=${name}`, {
    ...wanted.body,
    NetworkingConfig: { EndpointsConfig: { [first]: {} } },
  })
  try {
    for (const network of others) {
      await docker('POST', `/networks/${encodeURIComponent(network)}/connect`, { Container: name })
    }
    await docker('POST', `/containers/${name}/start`)
  } catch (error) {
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
    if (edge.kind === 'own' && PORT_TAKEN.test(error.message)) {
      // Something that is not a container holds the ports: the operator's own web server
      return describe({ kind: 'platform', platform: 'other' }, null, {
        note: 'Ports 80 and 443 of this server are used by another program.',
      })
    }
    throw error
  }
  return describe(edge, await inspectContainer(name))
}

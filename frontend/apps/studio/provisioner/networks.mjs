/**
 * A container remembers its networks by id. When a network is removed and made again under the
 * same name, as `docker compose down` and `up` do, a container that was stopped at that time
 * still asks for the old id and can't start. Its files and volumes are as they were.
 *
 * @param {Record<string, {NetworkID?: string, Aliases?: string[] | null}> | undefined} networks
 *   what the container remembers, by name
 * @param {Record<string, string | undefined>} ids the networks there are now, by name
 * @returns {{network: string, aliases: string[]}[]} the ones to connect again
 */
export function networksToReconnect(networks, ids) {
  return Object.entries(networks ?? {})
    .filter(([name, { NetworkID }]) => NetworkID && ids[name] && ids[name] !== NetworkID)
    .map(([network, { Aliases }]) => ({ network, aliases: Aliases ?? [] }))
}

/**
 * Connects a stopped container to the networks that carry the names of the ones it had.
 * @param {(method: string, path: string, body?: object, options?: object) => Promise<any>} docker
 * @param {string} name
 * @param {any} info what the engine says about the container; nothing to do without it
 */
export async function reconnectNetworks(docker, name, info) {
  if (!info || info.State?.Running) return
  const networks = info.NetworkSettings?.Networks
  const ids = {}
  for (const network of Object.keys(networks ?? {})) {
    const { status, data } = await docker('GET', `/networks/${encodeURIComponent(network)}`, undefined, {
      allow: [404],
    })
    if (status !== 404) ids[network] = data?.Id
  }
  for (const { network, aliases } of networksToReconnect(networks, ids)) {
    const path = `/networks/${encodeURIComponent(network)}`
    await docker('POST', `${path}/disconnect`, { Container: name, Force: true })
    await docker('POST', `${path}/connect`, {
      Container: name,
      EndpointConfig: { Aliases: aliases },
    })
  }
}

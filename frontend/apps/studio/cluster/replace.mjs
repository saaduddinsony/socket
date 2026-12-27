// How a joined server moves to another Socket version.
//
// The main server may only name a version number. The image it comes from is the one this
// server already runs, so a request can never point a server at someone else's image.
// The running container cannot replace itself, so it starts a short-lived helper from the
// new image; the helper swaps the container and puts the old one back if the new one
// does not stay up.

const VERSION = /^\d+\.\d+\.\d+$/

export function assertVersion(value) {
  if (typeof value !== 'string' || !VERSION.test(value))
    throw Object.assign(new Error('The version must look like 1.2.3'), { status: 400 })
  return value
}

/** Whether version `a` is lower than version `b`. A version that cannot be read is not older. */
export function isOlder(a, b) {
  if (!VERSION.test(String(a)) || !VERSION.test(String(b))) return false
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let at = 0; at < 3; at += 1) {
    if (left[at] !== right[at]) return left[at] < right[at]
  }
  return false
}

/** "registry:5000/owner/name:1.2.3" gives "registry:5000/owner/name". */
export function imageRepository(image) {
  const withoutDigest = String(image).split('@')[0]
  const slash = withoutDigest.lastIndexOf('/')
  const colon = withoutDigest.lastIndexOf(':')
  return colon > slash ? withoutDigest.slice(0, colon) : withoutDigest
}

/** What the person set on the container, without what the old image itself brought. */
export function ownEnv(containerEnv = [], imageEnv = []) {
  const fromImage = new Set(imageEnv || [])
  return (containerEnv || []).filter((entry) => !fromImage.has(entry))
}

/** The request that creates the same container from another image. */
export function replacementBody(old, oldImage, image) {
  const networks = Object.entries(old.NetworkSettings?.Networks || {})
  const [firstNetwork] = networks
  const sameAsImage = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  return {
    body: {
      Image: image,
      Env: ownEnv(old.Config?.Env, oldImage?.Config?.Env),
      Cmd: old.Config?.Cmd ?? undefined,
      Entrypoint: sameAsImage(old.Config?.Entrypoint, oldImage?.Config?.Entrypoint)
        ? undefined
        : old.Config?.Entrypoint,
      User: old.Config?.User || undefined,
      // The agent runs with the image's health check turned off (it is Studio's)
      Healthcheck: sameAsImage(old.Config?.Healthcheck, oldImage?.Config?.Healthcheck)
        ? undefined
        : old.Config?.Healthcheck,
      WorkingDir: sameAsImage(old.Config?.WorkingDir, oldImage?.Config?.WorkingDir)
        ? undefined
        : old.Config?.WorkingDir,
      HostConfig: old.HostConfig,
      NetworkingConfig: firstNetwork
        ? {
            EndpointsConfig: {
              [firstNetwork[0]]: { Aliases: userAliases(firstNetwork[1], old) },
            },
          }
        : undefined,
    },
    otherNetworks: networks
      .slice(1)
      .map(([name, settings]) => ({ name, aliases: userAliases(settings, old) })),
  }
}

function userAliases(settings, old) {
  const shortId = String(old.Id || '').slice(0, 12)
  return (settings?.Aliases || []).filter((alias) => alias !== shortId)
}

/** The words out of Docker's answer, which is one JSON object per line. */
export function readableError(text) {
  const last = String(text).trim().split('\n').pop() ?? ''
  try {
    const parsed = JSON.parse(last)
    return String(parsed.message || parsed.errorDetail?.message || parsed.error || last).slice(0, 300)
  } catch {
    return last.slice(0, 300)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function pull(docker, dockerRaw, repository, version) {
  const image = `${repository}:${version}`
  const query = `fromImage=${encodeURIComponent(repository)}&tag=${encodeURIComponent(version)}`
  let pullError = null
  try {
    const { status, body } = await dockerRaw('POST', `/images/create?${query}`)
    const text = body.toString('utf8')
    const failed = /"error(Detail)?":/.exec(text)
    if (status >= 400 || failed) pullError = readableError(text) || `Docker answered ${status}`
  } catch (error) {
    pullError = error.message
  }
  const { status } = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
    allow: [404],
  })
  if (status === 404)
    throw Object.assign(new Error(`The image ${image} could not be downloaded: ${pullError}`), {
      status: 502,
    })
  return image
}

/**
 * Runs in the joined server. Downloads the version and starts the helper that swaps the
 * container. Resolves before the swap, so the answer still reaches the main server.
 */
export async function startReplacement({ docker, dockerRaw, inspectContainer, self, version, current }) {
  assertVersion(version)
  if (version === current) return { version, already: true }
  // An older version has holes that were closed since. Nobody on the other end of the link
  // may take this server back to one; going back is done by hand on this server.
  if (isOlder(version, current)) {
    throw Object.assign(
      new Error(`This server runs ${current} and does not move back to ${version}. To go back, start its socket-node container from the older image by hand.`),
      { status: 409 }
    )
  }
  const me = await inspectContainer(self)
  if (!me)
    throw Object.assign(
      new Error('This server does not run in a container it can replace. Update it by hand.'),
      { status: 409 }
    )
  const name = me.Name.replace(/^\//, '')
  const image = await pull(docker, dockerRaw, imageRepository(me.Config.Image), version)
  const helper = `${name}-update`
  const socketBind = (me.HostConfig?.Binds || []).find((bind) => bind.endsWith(':/var/run/docker.sock'))
  if (!socketBind)
    throw Object.assign(new Error('This server has no access to Docker, so it cannot update itself.'), {
      status: 409,
    })

  await docker('DELETE', `/containers/${helper}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/create?name=${helper}`, {
    Image: image,
    User: 'root',
    Cmd: ['node', 'apps/studio/cluster/node.mjs', 'replace', name, image],
    Healthcheck: { Test: ['NONE'] },
    HostConfig: {
      Binds: [socketBind],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
      RestartPolicy: { Name: 'no' },
    },
  })
  await docker('POST', `/containers/${helper}/start`)
  return { version, started: true }
}

/**
 * Runs in the helper. Swaps `name` for a container from `image`. If the new one does not
 * stay up, the old one is put back and started again.
 */
export async function replaceContainer({ docker, inspectContainer, name, image, log = console.log, settleMs = 15000 }) {
  // Let the old container send its answer before it is stopped
  await sleep(Math.min(2000, settleMs))
  const old = await inspectContainer(name)
  if (!old) throw new Error(`There is no container named ${name}`)
  const { data: oldImage } = await docker('GET', `/images/${old.Image}/json`, undefined, { allow: [404] })
  const { body, otherNetworks } = replacementBody(old, oldImage, image)
  const parked = `${name}-old`

  await docker('DELETE', `/containers/${parked}?force=true`, undefined, { allow: [404] })
  await docker('POST', `/containers/${name}/stop?t=10`, undefined, { allow: [304, 404] })
  await docker('POST', `/containers/${name}/rename?name=${parked}`)
  log(`stopped ${name}, kept as ${parked}`)

  try {
    await docker('POST', `/containers/create?name=${name}`, body)
    for (const network of otherNetworks) {
      await docker('POST', `/networks/${encodeURIComponent(network.name)}/connect`, {
        Container: name,
        EndpointConfig: { Aliases: network.aliases },
      })
    }
    await docker('POST', `/containers/${name}/start`)
    const deadline = Date.now() + settleMs
    for (;;) {
      await sleep(Math.min(1000, settleMs))
      const now = await inspectContainer(name)
      if (!now?.State?.Running || now.State.Restarting || now.RestartCount > 0)
        throw new Error(`the new container did not stay up (${now?.State?.Status ?? 'gone'})`)
      if (Date.now() >= deadline) break
    }
  } catch (error) {
    log(`going back: ${error.message}`)
    await docker('DELETE', `/containers/${name}?force=true`, undefined, { allow: [404] })
    await docker('POST', `/containers/${parked}/rename?name=${name}`)
    await docker('POST', `/containers/${name}/start`, undefined, { allow: [304] })
    throw error
  }
  await docker('DELETE', `/containers/${parked}?force=true`, undefined, { allow: [404] })
  log(`${name} now runs ${image}`)
}

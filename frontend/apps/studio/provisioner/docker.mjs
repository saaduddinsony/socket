// The few Docker Engine API calls the helper needs, over the local socket.

import http from 'node:http'

const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock'

export class DockerError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** @returns {Promise<{status: number, body: Buffer}>} */
export function dockerRaw(method, path, body) {
  return new Promise((resolve, reject) => {
    // Files go in as an archive, everything else as JSON
    const isArchive = Buffer.isBuffer(body)
    const payload =
      body === undefined ? undefined : isArchive ? body : Buffer.from(JSON.stringify(body))
    const request = http.request(
      {
        socketPath: SOCKET,
        method,
        path,
        headers: payload
          ? {
              'Content-Type': isArchive ? 'application/x-tar' : 'application/json',
              'Content-Length': payload.length,
            }
          : {},
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks) })
        )
      }
    )
    request.on('error', (error) =>
      reject(new DockerError(503, `Docker cannot be reached at ${SOCKET}: ${error.message}`))
    )
    if (payload) request.write(payload)
    request.end()
  })
}

export async function docker(method, path, body, { allow = [] } = {}) {
  const { status, body: raw } = await dockerRaw(method, path, body)
  const text = raw.toString('utf8')
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
  if (status >= 400 && !allow.includes(status)) {
    throw new DockerError(status, parsed?.message || text || `Docker answered ${status}`)
  }
  return { status, data: parsed }
}

/**
 * `docker inspect` of a container, with only the settings it was started with: those that
 * come from its image, such as the language, may not fit an image of another version.
 */
export async function inspectWithOwnEnv(name) {
  const info = await inspectContainer(name)
  if (!info) return null
  const { data } = await docker('GET', `/images/${encodeURIComponent(info.Image)}/json`, undefined, {
    allow: [404],
  })
  const given = new Set(data?.Config?.Env ?? [])
  const Env = (info.Config.Env ?? []).filter((line) => !given.has(line))
  return { ...info, Config: { ...info.Config, Env } }
}

export async function inspectContainer(name) {
  const { status, data } = await docker(
    'GET',
    `/containers/${encodeURIComponent(name)}/json`,
    undefined,
    {
      allow: [404],
    }
  )
  return status === 404 ? null : data
}

/**
 * Makes sure an image is on this server, and downloads it when it is not.
 * @param {string} image  such as supabase/postgres:17.6.1.136
 * @param {(percent: number) => void} [onProgress]  how much of the known layers has arrived
 */
export async function ensureImage(image, onProgress = () => {}) {
  const { status } = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
    allow: [404],
  })
  if (status === 200) return false
  const at = image.lastIndexOf(':')
  const query = `fromImage=${encodeURIComponent(image.slice(0, at))}&tag=${encodeURIComponent(image.slice(at + 1))}`
  const layers = new Map()
  let failure = null
  const read = (line) => {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      return
    }
    if (entry.error) failure = entry.error
    if (entry.status !== 'Downloading' || !entry.progressDetail?.total) return
    layers.set(entry.id, [entry.progressDetail.current, entry.progressDetail.total])
    const sums = [...layers.values()].reduce((sum, [now, all]) => [sum[0] + now, sum[1] + all], [0, 0])
    onProgress(Math.min(99, Math.floor((sums[0] / sums[1]) * 100)))
  }
  await new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath: SOCKET, method: 'POST', path: `/images/create?${query}` },
      (response) => {
        let rest = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          const lines = (rest + chunk).split('\n')
          rest = lines.pop()
          lines.forEach(read)
        })
        response.on('error', reject)
        response.on('end', () => {
          read(rest)
          if (response.statusCode >= 400 && !failure) failure = rest || `Docker answered ${response.statusCode}`
          resolve()
        })
      }
    )
    request.on('error', (error) =>
      reject(new DockerError(503, `Docker cannot be reached at ${SOCKET}: ${error.message}`))
    )
    request.end()
  })
  const after = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
    allow: [404],
  })
  if (after.status !== 200) {
    throw new DockerError(502, `${image} could not be downloaded: ${failure || 'no reason was given'}`)
  }
  return true
}

/** Splits Docker's multiplexed stream into the text the command wrote. */
export function demux(buffer) {
  let out = ''
  let offset = 0
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset + 4)
    out += buffer.subarray(offset + 8, offset + 8 + size).toString('utf8')
    offset += 8 + size
  }
  return out
}

/** Runs a command in a container and returns what it wrote and its exit code. */
export async function execIn(container, cmd, env = [], { user } = {}) {
  const { data } = await docker('POST', `/containers/${encodeURIComponent(container)}/exec`, {
    AttachStdout: true,
    AttachStderr: true,
    Cmd: cmd,
    Env: env,
    ...(user ? { User: user } : {}),
  })
  const { body } = await dockerRaw('POST', `/exec/${data.Id}/start`, { Detach: false, Tty: false })
  const { data: state } = await docker('GET', `/exec/${data.Id}/json`)
  return { output: demux(body), exitCode: state.ExitCode }
}

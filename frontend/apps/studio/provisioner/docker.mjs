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

// What a project's code runner is made of. Pure functions: no Docker, no network.
//
// The code runner runs the programs that agents write (see code-runner/README.md at the root
// of the repository). It is a container of its own for every project that switched it on, and
// it is not part of docker-compose.yml: a server where nobody uses it neither downloads nor
// runs anything. The container is the only record of the switch, so nothing that can be
// written to a database, a restored backup included, can turn it on.

/** Built from code-runner/, whose VERSION is the tag */
export const CODE_RUNNER_IMAGE = 'ghcr.io/saaduddinsony/socket-code-runner:1.1.0'
export const CODE_RUNNER_LABEL = 'socket.code-runner'
/** Where the socket file is, in the runner and in the AI service */
export const CODE_RUNNER_DIR = '/run/code-runner'

const REF = /^[a-z][a-z0-9]{3,39}$/

export function assertCodeRunnerRef(ref) {
  if (typeof ref !== 'string' || !REF.test(ref)) {
    throw new Error(
      'A project ref has 4 to 40 lowercase letters and digits and starts with a letter'
    )
  }
  return ref
}

/**
 * @param {string} ref  `default` for the project Socket was installed with. The volume of that
 *   one is also named in docker-compose.yml, where its AI service mounts it.
 */
export function codeRunnerNames(ref) {
  assertCodeRunnerRef(ref)
  return { container: `socket-${ref}-code-runner`, volume: `socket-${ref}-code-runner` }
}

function wholeNumber(value, fallback, min, max) {
  const number = Number(value)
  if (value === undefined || value === '' || !Number.isInteger(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/** The limits this server's owner set, from the helper's own settings. Never from a request. */
export function codeRunnerSettings(env = {}) {
  return {
    image: env.SOCKET_CODE_RUNNER_IMAGE || CODE_RUNNER_IMAGE,
    seconds: wholeNumber(env.SOCKET_CODE_SECONDS, 30, 1, 120),
    memoryMb: wholeNumber(env.SOCKET_CODE_MEMORY_MB, 640, 256, 4096),
    atOnce: wholeNumber(env.SOCKET_CODE_AT_ONCE, 1, 1, 4),
    perHour: wholeNumber(env.SOCKET_CODE_PER_HOUR, 200, 1, 10000),
  }
}

/** For the supervisor, and for the files of a run on their way through it */
const SUPERVISOR_MB = 256

export function buildCodeRunner(ref, settings) {
  const names = codeRunnerNames(ref)
  const memory = (settings.memoryMb * settings.atOnce + SUPERVISOR_MB) * 1024 * 1024
  return {
    name: names.container,
    volume: names.volume,
    body: {
      Image: settings.image,
      // Limits and nothing else: no key, no address, no name of anything
      Env: [
        `CODE_RUNNER_SECONDS=${settings.seconds}`,
        `CODE_RUNNER_MEMORY_MB=${settings.memoryMb}`,
        `CODE_RUNNER_AT_ONCE=${settings.atOnce}`,
        `CODE_RUNNER_PER_HOUR=${settings.perHour}`,
      ],
      Labels: {
        'socket.project': ref,
        'socket.role': 'code-runner',
        [CODE_RUNNER_LABEL]: JSON.stringify(settings),
      },
      HostConfig: {
        // No network, not even one that leads nowhere
        NetworkMode: 'none',
        RestartPolicy: { Name: 'unless-stopped' },
        Binds: [`${names.volume}:${CODE_RUNNER_DIR}`],
        ReadonlyRootfs: true,
        IpcMode: 'none',
        CapDrop: ['ALL'],
        // To start a program as another user, and to stop it; and CHOWN, so the supervisor can
        // give the socket to the AI service's user. A program itself has none of these.
        CapAdd: ['SETUID', 'SETGID', 'KILL', 'CHOWN'],
        SecurityOpt: ['no-new-privileges:true'],
        Memory: memory,
        // The same number: nothing of a program goes to the server's swap
        MemorySwap: memory,
        NanoCpus: 1e9,
        PidsLimit: 64 + 64 * settings.atOnce,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '2' } },
      },
    },
  }
}

/** The settings a code runner was started with, or null when the container is not one. */
export function codeRunnerSettingsOf(info) {
  const raw = info?.Config?.Labels?.[CODE_RUNNER_LABEL]
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/** Whether a running code runner is what this version of Socket would start. */
export function codeRunnerIsCurrent(info, ref, settings) {
  const wanted = buildCodeRunner(ref, settings).body
  const host = info?.HostConfig ?? {}
  return (
    info?.Config?.Image === wanted.Image &&
    info?.Config?.Labels?.[CODE_RUNNER_LABEL] === wanted.Labels[CODE_RUNNER_LABEL] &&
    // The walls, as Docker really has them
    host.NetworkMode === 'none' &&
    host.ReadonlyRootfs === true &&
    host.Memory === wanted.HostConfig.Memory
  )
}

/**
 * Whether the project's AI service has the folder with the socket file. One that was started
 * before this version has not, and gets it when it is updated.
 * @param {object | null} info  `docker inspect` of the AI service's container
 */
export function aiCanReach(info, ref) {
  const { volume } = codeRunnerNames(ref)
  return (info?.Mounts ?? []).some(
    (mount) => mount.Name === volume && mount.Destination === CODE_RUNNER_DIR
  )
}

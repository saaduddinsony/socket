// Socket's launcher, for hosting platforms that start containers themselves instead of running
// Docker Compose (OpenShip, for one). Such a platform ignores container names, volume names,
// networks and files mounted from the repository, which the Socket stack is built on, and it
// owns everything it starts: a redeploy or a deleted project there takes the volumes along.
//
// So the platform starts only this small service. It sets Socket up next to the platform as
// the ordinary Compose install in one folder of the server, and passes requests on to its
// gateway. The database, the uploaded files, the keys and the settings belong to that install
// and not to the platform: a redeploy starts this service again, and it finds the install as
// it was. It never removes a container, a volume or a file of the install, and it never
// rewrites a secret.
//
// A redeploy with a newer image updates the install the way the Updates page does, with a
// backup first and the same going back when the new version does not come up.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { docker, execIn, inspectContainer } from './docker.mjs'
import {
  backupName,
  buildEnvFile,
  buildSecrets,
  helperTokenFile,
  ignoredSecrets,
  isHelperSecret,
  isPortConflict,
  knownSettings,
  nextGatewayPorts,
  parseEnv,
  settingsToApply,
  versionPlan,
  waitingResponse,
} from './launch-lib.mjs'
import {
  assertManifest,
  assertRepo,
  bundleName,
  isBundlePath,
  MANIFEST_NAME,
  releaseSource,
  setEnvValue,
} from './update-lib.mjs'

const env = process.env
const DIR = path.resolve(env.SOCKET_INSTALL_DIR || '/opt/socket')
const PROJECT = 'default'
const PREFIX = env.SOCKET_DEFAULT_PREFIX || 'default-'
const COMPOSE = env.SOCKET_COMPOSE_BIN || 'docker-compose'
const PORT = Number(env.SOCKET_LAUNCHER_PORT || 8000)
const GATEWAY = { host: `${PREFIX}kong`, port: 8000 }
const COMPOSE_FILE = path.join(DIR, 'docker-compose.yml')
const ENV_FILE = path.join(DIR, '.env')
const DATABASE_VOLUME = `${PROJECT}_default_db-data`
const MAX_DOWNLOAD = 50 * 1024 * 1024

const state = { ready: false, step: 'Starting', error: null }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function step(text) {
  state.step = text
  console.log(`[socket] ${text}`)
}

const exists = (file) =>
  stat(file).then(
    () => true,
    () => false
  )

async function download(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'socket-launcher' },
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  const body = Buffer.from(await response.arrayBuffer())
  if (body.length > MAX_DOWNLOAD) throw new Error(`${url} is larger than a release can be`)
  return body
}

/** Runs a program and returns what it wrote. Rejects with the end of its output when it fails. */
function run(command, args, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    // A clean environment: Compose prefers its own environment over the .env file, and the
    // variables of this container are the platform's, not the install's settings.
    const child = spawn(command, args, {
      cwd,
      env: { PATH: env.PATH, HOME: '/tmp' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) return resolve(stdout)
      const tail = stderr.trim().split('\n').slice(-6).join(' | ')
      reject(
        new Error(`${path.basename(command)} ${args.at(-1)} failed: ${tail || `exit ${code}`}`)
      )
    })
    if (input !== undefined) child.stdin.end(input)
  })
}

const compose = (args) =>
  run(
    COMPOSE,
    [
      '-p',
      PROJECT,
      '--project-directory',
      DIR,
      '--env-file',
      ENV_FILE,
      '-f',
      COMPOSE_FILE,
      ...args,
    ],
    { cwd: DIR }
  )

async function listFiles(dir, base = dir) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await listFiles(full, base)))
    else if (entry.isFile()) files.push(path.relative(base, full))
    else throw new Error(`The release holds something that is not a file: ${entry.name}`)
  }
  return files
}

/** This container, as Docker knows it. */
async function inspectSelf() {
  for (const name of [env.SOCKET_LAUNCHER_NAME, os.hostname()]) {
    const info = name ? await inspectContainer(name) : null
    if (info) return info
  }
  return null
}

/**
 * Compose runs in this container, and Docker resolves the folders it mounts on the server.
 * Both must mean the same folder, or the gateway and the database would get empty files.
 */
async function assertInstallFolder() {
  await docker('GET', '/version')
  const self = await inspectSelf()
  const mount = (self?.Mounts ?? []).find((item) => item.Destination === DIR)
  if (!mount || mount.Type !== 'bind' || mount.Source !== DIR) {
    throw new Error(
      `The folder ${DIR} of the server must be mounted into this container at the same path (-v ${DIR}:${DIR}). Start Socket with the file deploy/openship/docker-compose.yml, which does this.`
    )
  }
}

const releases = () =>
  releaseSource({
    repo: assertRepo(env.SOCKET_UPDATE_REPO || 'saaduddinsony/socket'),
    mirror: env.SOCKET_UPDATE_MIRROR || '',
  })

/** The version to install: the one of this image, or the newest release for an unnumbered build. */
async function chooseVersion() {
  if (/^\d+\.\d+\.\d+$/.test(env.SOCKET_VERSION ?? '')) return env.SOCKET_VERSION
  const manifest = JSON.parse((await download(releases().latest)).toString('utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(manifest?.version ?? '')) {
    throw new Error('The newest release could not be read')
  }
  return manifest.version
}

/** Downloads a release, checks it and returns the folder it was unpacked in. */
async function fetchRelease(version) {
  const source = releases()
  const manifest = assertManifest(
    JSON.parse((await download(source.file(version, MANIFEST_NAME))).toString('utf8')),
    version
  )
  const bundle = await download(source.file(version, bundleName(version)))
  const checksum = crypto.createHash('sha256').update(bundle).digest('hex')
  if (checksum !== manifest.bundle.sha256) {
    throw new Error('The downloaded release does not match its checksum')
  }
  const temp = await mkdtemp('/tmp/socket-release-')
  await run('tar', ['-xzf', '-', '--no-same-owner', '--no-same-permissions', '-C', temp], {
    input: bundle,
  })
  const files = await listFiles(temp)
  const unexpected = files.filter((file) => !isBundlePath(file))
  if (unexpected.length || !files.includes('docker-compose.yml')) {
    throw new Error(`The release holds files an install may not write: ${unexpected.join(', ')}`)
  }
  return { temp, files }
}

async function volumeExists(name) {
  const { status } = await docker('GET', `/volumes/${encodeURIComponent(name)}`, undefined, {
    allow: [404],
  })
  return status === 200
}

/** Starts the services, moving the gateway's host ports when something else has them. */
async function startServices() {
  // As the updater does: download only what the server does not have, then start without
  // asking the registry again. The install names a numbered version, which never changes,
  // and a redeploy must not fail because the registry cannot be reached.
  await compose(['pull', '--quiet', '--policy', 'missing'])
  for (let attempt = 0; ; attempt += 1) {
    try {
      await compose(['up', '-d', '--pull', 'never', '--remove-orphans'])
      return
    } catch (error) {
      if (!isPortConflict(error.message) || attempt >= 3) throw error
      const ports = nextGatewayPorts(attempt)
      console.log(
        `[socket] A port of the gateway is taken on this server, trying ${ports.KONG_HTTP_PORT}`
      )
      let text = await readFile(ENV_FILE, 'utf8')
      for (const [key, value] of Object.entries(ports)) text = setEnvValue(text, key, value)
      await writeFile(ENV_FILE, text, { mode: 0o600 })
    }
  }
}

async function install() {
  // A file left by an install that was interrupted, or put back by the operator: its keys are
  // the ones to use
  const keptEnv = await readFile(ENV_FILE, 'utf8').catch(() => null)
  // A database without the file that holds its passwords: new passwords would lock it.
  if (keptEnv === null && (await volumeExists(DATABASE_VOLUME))) {
    throw new Error(
      `This server has the database of an earlier Socket install (the volume ${DATABASE_VOLUME}), but ${ENV_FILE} with its keys is gone. Put that file back and deploy again. Nothing was changed. To set up a new install next to the old data instead, rename or remove that volume yourself.`
    )
  }

  step('Downloading Socket')
  const version = await chooseVersion()
  const { temp, files } = await fetchRelease(version)

  step(`Setting up Socket ${version}`)
  await mkdir(DIR, { recursive: true })
  let secrets = null
  let generatedPassword = false
  if (keptEnv === null) {
    const exampleText = await readFile(path.join(temp, '.env.example'), 'utf8')
    const settings = knownSettings(exampleText, env)
    secrets = buildSecrets(settings)
    generatedPassword = !settings.DASHBOARD_PASSWORD
    await writeFile(
      ENV_FILE,
      buildEnvFile({
        exampleText,
        settings,
        secrets,
        version,
        // Requests come in through this service, so the gateway needs no port on the
        // server's public addresses
        extra: {
          KONG_HTTP_PORT: settings.KONG_HTTP_PORT ?? '127.0.0.1:8000',
          KONG_HTTPS_PORT: settings.KONG_HTTPS_PORT ?? '127.0.0.1:8443',
        },
      }),
      { mode: 0o600, flag: 'wx' }
    )
  } else {
    console.log(`[socket] Using the keys and settings already in ${ENV_FILE}`)
  }
  // The compose file last: it is what marks the folder as an install
  const ordered = [...files.filter((file) => file !== 'docker-compose.yml'), 'docker-compose.yml']
  for (const file of ordered) {
    const target = path.join(DIR, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, await readFile(path.join(temp, file)))
    if (file.endsWith('.sh')) await chmod(target, 0o755)
  }
  await rm(temp, { recursive: true, force: true })

  step('Downloading and starting the services (this takes a few minutes the first time)')
  await startServices()

  console.log(`[socket] Socket ${version} is installed in ${DIR}`)
  if (secrets) console.log(`[socket] Dashboard user: ${secrets.DASHBOARD_USERNAME}`)
  if (generatedPassword) {
    console.log(
      `[socket] Dashboard password (shown once, also kept as DASHBOARD_PASSWORD in ${ENV_FILE}): ${secrets.DASHBOARD_PASSWORD}`
    )
  }
}

/** Makes a backup the way Studio does, so the updater can go back to it. '' when it fails. */
async function backupBeforeUpdate() {
  const name = backupName()
  const script = [
    'set -e',
    'dir="${SOCKET_BACKUP_DIR:-/app/backups}"',
    'mkdir -p "$dir"',
    'export PGPASSWORD="$POSTGRES_PASSWORD" PGCONNECT_TIMEOUT=15',
    'pg_dump --format=custom -h "${POSTGRES_TOOLS_HOST:-db}" -p 5432 -U "${POSTGRES_USER_READ_WRITE:-supabase_admin}" -d "${POSTGRES_DB:-postgres}" -f "$dir/$1.partial"',
    'pg_restore --list "$dir/$1.partial" >/dev/null',
    'mv "$dir/$1.partial" "$dir/$1"',
  ].join('\n')
  try {
    const result = await execIn(`${PREFIX}studio`, ['sh', '-c', script, 'backup', name])
    if (result.exitCode !== 0) throw new Error(result.output.trim().slice(-300))
    return name
  } catch (error) {
    console.log(`[socket] No backup could be made before the update: ${error.message}`)
    return ''
  }
}

/**
 * What the project helper wants to see with a request. From the release that gave it a
 * secret of its own, that secret is in a file inside its container; before, it was made
 * from the JWT secret. Asked again for every request: an update replaces the helper.
 */
async function helperToken() {
  const helper = await inspectContainer(`${PREFIX}provisioner`).catch(() => null)
  const file = helperTokenFile(helper?.Config?.Env)
  if (file) {
    const result = await execIn(`${PREFIX}provisioner`, ['cat', file])
    const secret = result.output.trim()
    if (result.exitCode !== 0 || !isHelperSecret(secret)) {
      throw new Error('the project helper has not written its secret yet')
    }
    return secret
  }
  const secret = parseEnv(await readFile(ENV_FILE, 'utf8')).JWT_SECRET
  return crypto.createHash('sha256').update(`socket-provisioner:${secret}`).digest('hex')
}

async function provisioner(method, route, body) {
  const token = await helperToken()
  const response = await fetch(`http://${PREFIX}provisioner:3002${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `the project helper answered ${response.status}`)
  return data
}

/**
 * Updates the install to the version of this image, through the same updater the Updates
 * page uses. A failed update goes back by itself; either way the install keeps running.
 */
async function update(version) {
  step(`Updating Socket to ${version}`)
  const backup = await backupBeforeUpdate()
  try {
    await provisioner('POST', '/update', { version, backup })
  } catch (error) {
    console.log(`[socket] The update to ${version} could not start: ${error.message}`)
    return
  }
  const deadline = Date.now() + 40 * 60_000
  let last = ''
  while (Date.now() < deadline) {
    await sleep(5000)
    // The helper is replaced during the update, so it does not answer for a while
    const status = await provisioner('GET', '/update').catch(() => null)
    if (!status) continue
    if (status.step && status.step !== last) {
      last = status.step
      step(`Updating Socket to ${version}: ${status.step}`)
    }
    if (status.state === 'done') {
      console.log(`[socket] Socket is now on ${version}`)
      return
    }
    if (status.state === 'failed') {
      console.log(
        `[socket] The update to ${version} did not work and Socket went back to the version before: ${status.error}`
      )
      return
    }
  }
  console.log(`[socket] The update to ${version} did not finish in time. See Settings > Updates.`)
}

async function startExisting() {
  const envText = await readFile(ENV_FILE, 'utf8').catch(() => null)
  if (envText === null) {
    throw new Error(
      `${DIR} holds a Socket install without its .env file. Put the file back and deploy again. Nothing was changed.`
    )
  }
  const exampleText = await readFile(path.join(DIR, '.env.example'), 'utf8').catch(() => '')

  const ignored = ignoredSecrets({ envText, environment: env })
  if (ignored.length) {
    console.log(
      `[socket] Kept the keys this server was set up with. These variables differ from them and were not used: ${ignored.join(', ')}`
    )
  }
  const changes = settingsToApply({ exampleText, envText, environment: env })
  if (Object.keys(changes).length) {
    let text = envText
    for (const [key, value] of Object.entries(changes)) text = setEnvValue(text, key, value)
    await writeFile(ENV_FILE, text, { mode: 0o600 })
    console.log(`[socket] Applied settings: ${Object.keys(changes).join(', ')}`)
  }

  step('Starting the services')
  await startServices()

  const installed = parseEnv(envText).SOCKET_STUDIO_VERSION
  return versionPlan({ installed, launcher: env.SOCKET_VERSION })
}

/** The network of the install, and this container on it, so the gateway can be reached by name. */
async function joinInstallNetwork() {
  const gateway = await inspectContainer(GATEWAY.host)
  const networks = Object.keys(gateway?.NetworkSettings?.Networks ?? {})
  const network = networks.find((name) => name === `${PROJECT}-network`) ?? networks[0]
  if (!network) throw new Error('The gateway of the install is not running')
  // A helper container shares the network of the one the platform started
  const self = env.SOCKET_LAUNCHER_NETWORK_CONTAINER || (await inspectSelf())?.Id
  if (!self) throw new Error('This container could not find itself in Docker')
  const { status, data } = await docker(
    'POST',
    `/networks/${encodeURIComponent(network)}/connect`,
    { Container: self },
    { allow: [403, 409] }
  )
  if (status >= 400 && !/already exists/i.test(data?.message ?? '')) {
    throw new Error(`Could not join the network ${network}: ${data?.message}`)
  }
}

function gatewayAnswers() {
  return new Promise((resolve) => {
    const request = fetch(`http://${GATEWAY.host}:${GATEWAY.port}/api/get-utc-time`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    request.then(
      (response) => resolve(response.status < 500),
      () => resolve(false)
    )
  })
}

async function waitForGateway(seconds) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    if (await gatewayAnswers()) return
    if (Date.now() > deadline) {
      throw new Error(
        `The dashboard did not answer within ${seconds} seconds. Check the services with: docker ps --filter name=${PREFIX}`
      )
    }
    await sleep(3000)
  }
}

/** Passes every connection on to the gateway, and answers by itself until there is one. */
function startProxy() {
  const server = net.createServer((client) => {
    client.on('error', () => client.destroy())
    if (!state.ready) {
      client.once('data', () => client.end(waitingResponse(state)))
      client.setTimeout(10_000, () => client.destroy())
      return
    }
    const upstream = net.connect(GATEWAY.port, GATEWAY.host)
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  })
  server.listen(PORT, '0.0.0.0')
  return server
}

async function main() {
  await assertInstallFolder()

  let plan = { action: 'start' }
  const gateway = await inspectContainer(GATEWAY.host)
  const folder = gateway?.Config?.Labels?.['com.docker.compose.project.working_dir']
  if (gateway && folder !== DIR) {
    // Socket already runs on this server, set up another way. One server holds one install.
    console.log(
      `[socket] Socket already runs on this server${folder ? ` from ${folder}` : ''}. Using that install and changing nothing in it.`
    )
  } else if (await exists(COMPOSE_FILE)) {
    plan = await startExisting()
  } else {
    await install()
  }

  step('Waiting for the services')
  await joinInstallNetwork()
  await waitForGateway(900)
  state.ready = true
  step('Socket is running')
  // Requests are served during an update, as they are when it runs from the Updates page
  if (plan.action === 'update') await update(plan.version)
}

// The install keeps running when this service stops: a redeploy stops it every time.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))

startProxy()
main().catch((error) => {
  state.error = error.message
  console.error(`[socket] ${error.message}`)
  // Stay up for a while so the message can be read in the browser too, then let the
  // platform start this service again
  setTimeout(() => process.exit(1), 60_000)
})

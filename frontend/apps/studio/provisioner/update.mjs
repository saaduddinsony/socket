// Socket's updater. The project helper starts it in a container of its own, because an update
// replaces every service of the install, the helper included, and something has to stay alive
// to finish the job and to go back when the new version does not come up.
//
// It never writes the .env secrets, the database or the uploaded files. It replaces the
// files a release brings (see isBundlePath), pins the Studio version, and restarts the
// services with Docker Compose, exactly as an operator would by hand.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { docker, execIn, inspectContainer } from './docker.mjs'
import {
  assertBackupName,
  assertManifest,
  assertVersion,
  bundleName,
  composeArgs,
  describeMountChanges,
  isBundlePath,
  KEEP_FILE,
  keptSettings,
  MANIFEST_NAME,
  mountChanges,
  releaseSource,
  schemasToRestore,
  setEnvValue,
  splitList,
  STATE_DIR,
} from './update-lib.mjs'

const env = process.env
const COMPOSE = env.SOCKET_COMPOSE_BIN || 'docker-compose'
const PREFIX = env.SOCKET_DEFAULT_PREFIX || 'default-'
const KEPT_BACKUPS = 3
const MAX_DOWNLOAD = 50 * 1024 * 1024

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function progress(step, extra = {}) {
  console.log(JSON.stringify({ socketUpdate: { step, at: new Date().toISOString(), ...extra } }))
}

async function download(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'socket-updater' },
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
    // A clean environment: compose prefers its own environment over the .env file, and this
    // container's variables are not the install's settings.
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
      reject(new Error(`${path.basename(command)} ${args.at(-1)} failed: ${tail || `exit ${code}`}`))
    })
    if (input !== undefined) child.stdin.end(input)
  })
}

async function exists(file) {
  return stat(file).then(
    () => true,
    () => false
  )
}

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

/** The containers of this install's compose project, with what an update must keep. */
async function projectContainers(project) {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  )
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  const containers = []
  for (const item of data ?? []) {
    const info = await inspectContainer(item.Id)
    if (!info) continue
    const { data: image } = await docker('GET', `/images/${info.Image}/json`, undefined, {
      allow: [404],
    })
    containers.push({
      id: info.Id,
      name: info.Name.replace(/^\//, ''),
      service: info.Config.Labels['com.docker.compose.service'],
      labels: info.Config.Labels,
      imageLabels: image?.Config?.Labels ?? {},
      imageRef: info.Config.Image,
      imageId: info.Image,
      networks: Object.keys(info.NetworkSettings?.Networks ?? {}),
      mounts: info.Mounts ?? [],
    })
  }
  return containers
}

const isUp = (info) => {
  const health = info?.State?.Health?.Status
  return !!info?.State?.Running && !info.State.Restarting && (!health || health === 'healthy')
}

/** A service that runs once and ends, such as a copy step before another service starts. */
const finishedItsJob = (info) => {
  const policy = info?.HostConfig?.RestartPolicy?.Name
  return (
    info?.State?.Status === 'exited' && info.State.ExitCode === 0 && (!policy || policy === 'no')
  )
}

/** The services of the project that do not run, or fail their health check. */
async function servicesDown(project) {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`com.docker.compose.project=${project}`] })
  )
  const { data } = await docker('GET', `/containers/json?all=true&filters=${filters}`)
  const down = []
  const restarts = {}
  for (const item of data ?? []) {
    const info = await inspectContainer(item.Id)
    if (isUp(info) || finishedItsJob(info)) continue
    const service = item.Labels?.['com.docker.compose.service'] ?? item.Id.slice(0, 12)
    down.push(service)
    restarts[service] = info?.RestartCount ?? 0
  }
  return { down, restarts, total: (data ?? []).length }
}

/**
 * Waits until the services run and the ones with a health check pass it.
 * @param ignore Services that were already down before the update: they are not its doing,
 *   and must not send a working update back.
 */
async function waitForStack(project, seconds, ignore = []) {
  const deadline = Date.now() + seconds * 1000
  const firstSeen = {}
  for (;;) {
    const { down, restarts, total } = await servicesDown(project)
    const pending = down.filter((service) => !ignore.includes(service))
    if (!pending.length && total) return
    // A service that keeps crashing will not get better by waiting
    for (const service of pending) {
      firstSeen[service] ??= restarts[service]
      if (restarts[service] - firstSeen[service] >= 3) {
        throw new Error(`The ${service} service keeps crashing with the new version`)
      }
    }
    if (Date.now() > deadline) {
      throw new Error(
        `These services did not come up within ${seconds} seconds: ${pending.join(', ')}`
      )
    }
    await sleep(3000)
  }
}

/** The dashboard must answer through the gateway. A 5xx means the gateway and Studio disagree. */
async function checkDashboard() {
  const script =
    `fetch('http://${PREFIX}kong:8000/api/get-utc-time',{redirect:'manual'}).then(r=>{console.log(r.status);process.exit(r.status<500?0:1)}).catch(e=>{console.log(e.message);process.exit(1)})`
  let last = ''
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await execIn(`${PREFIX}studio`, ['node', '-e', script]).catch((error) => ({
      exitCode: 1,
      output: error.message,
    }))
    if (result.exitCode === 0) return
    last = result.output.trim()
    await sleep(3000)
  }
  throw new Error(`The dashboard does not answer through the gateway (${last || 'no answer'})`)
}

/**
 * Puts schemas back from a backup, all of them or none (see restore-schemas.mjs). Runs in
 * the Studio container, which has the backups, the database tools and the database login.
 */
async function restoreSchemas(backup, schemas) {
  const result = await execIn(`${PREFIX}studio`, [
    'sh',
    '-c',
    'backup="$1"; shift; exec node apps/studio/provisioner/restore-schemas.mjs "${SOCKET_BACKUP_DIR:-/app/backups}/$backup" "$@"',
    'restore',
    backup,
    ...schemas,
  ])
  if (result.exitCode !== 0) {
    throw new Error(
      `the schemas ${schemas.join(', ')} could not be restored from ${backup}: ${result.output.trim().slice(-600)}`
    )
  }
}

async function main() {
  const version = assertVersion(env.SOCKET_UPDATE_VERSION)
  const project = env.SOCKET_UPDATE_PROJECT
  const workdir = env.SOCKET_UPDATE_WORKDIR
  const labelFiles = splitList(env.SOCKET_UPDATE_CONFIG_FILES)
  const envFiles = splitList(env.SOCKET_UPDATE_ENV_FILES)
  if (!project || !workdir || !labelFiles.length) throw new Error('The updater was started wrong')

  const keepFile = path.join(workdir, KEEP_FILE)
  // The file an earlier update wrote is ours to rewrite, the others are the operator's
  const configFiles = labelFiles.filter((file) => file !== keepFile)
  const composeFile = configFiles[0]
  const envFile = envFiles[0] ?? path.join(workdir, '.env')
  const inside = (file) => !path.relative(workdir, file).startsWith('..')
  if (![...configFiles, ...envFiles].every(inside)) {
    throw new Error(
      'This install keeps its compose or .env file outside its folder, so it cannot be updated from here'
    )
  }
  const compose = (args, keep) =>
    run(COMPOSE, [...composeArgs({ project, workdir, envFiles, configFiles, keepFile: keep }), ...args], {
      cwd: workdir,
    })

  // 1. The release, checked before anything on this server changes
  progress('Downloading the release')
  const source = releaseSource({ repo: env.SOCKET_UPDATE_REPO, mirror: env.SOCKET_UPDATE_MIRROR })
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
    throw new Error(`The release holds files an update may not write: ${unexpected.join(', ')}`)
  }

  // 2. What runs now, and a copy of every file this update will replace
  progress('Saving the current version')
  const before = await projectContainers(project)
  const { down: downBefore } = await servicesDown(project)
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
  const stateRoot = path.join(workdir, STATE_DIR)
  const saved = path.join(stateRoot, `${stamp}-before-${version}`)
  await mkdir(path.join(saved, 'files'), { recursive: true, mode: 0o700 })
  const targets = files.map((file) => ({
    file,
    target: file === 'docker-compose.yml' ? composeFile : path.join(workdir, file),
  }))
  const touched = [...targets.map((item) => item.target), envFile, keepFile]
  const existed = {}
  for (const target of touched) {
    existed[target] = await exists(target)
    if (!existed[target]) continue
    const copy = path.join(saved, 'files', path.relative(workdir, target))
    await mkdir(path.dirname(copy), { recursive: true })
    await cp(target, copy, { preserveTimestamps: true })
  }
  await writeFile(
    path.join(saved, 'state.json'),
    JSON.stringify(
      {
        from: env.SOCKET_UPDATE_FROM || null,
        to: version,
        at: new Date().toISOString(),
        project,
        configFiles: labelFiles,
        envFiles,
        images: before.map(({ service, imageRef, imageId }) => ({ service, imageRef, imageId })),
      },
      null,
      2
    )
  )
  for (const old of (await readdir(stateRoot)).sort().slice(0, -KEPT_BACKUPS)) {
    await rm(path.join(stateRoot, old), { recursive: true, force: true })
  }

  const restoreFiles = async () => {
    for (const target of touched) {
      if (existed[target]) {
        await cp(path.join(saved, 'files', path.relative(workdir, target)), target)
      } else {
        await rm(target, { force: true })
      }
    }
  }

  // 3. The new files. Nothing restarts yet, so a failure here only needs the files put back.
  let restarted = false
  let migrated = { services: [], schemas: [] }
  const backup = assertBackupName(env.SOCKET_UPDATE_BACKUP)
  try {
    progress('Writing the new files')
    for (const { file, target } of targets) {
      await mkdir(path.dirname(target), { recursive: true })
      // Written in place: these files are mounted into containers one by one, and a
      // replaced file would leave the mount pointing at the old one.
      await writeFile(target, await readFile(path.join(temp, file)))
    }
    const envText = existed[envFile] ? await readFile(envFile, 'utf8') : ''
    await writeFile(envFile, setEnvValue(envText, 'SOCKET_STUDIO_VERSION', version), {
      mode: 0o600,
    })
    await rm(keepFile, { force: true })

    const config = JSON.parse(await compose(['config', '--format', 'json']))
    const moved = mountChanges({ containers: before, config, allowed: manifest.moved_mounts })
    if (moved.length) {
      throw new Error(
        `This update would move data to another place, so it was stopped before changing anything: ${describeMountChanges(moved)}. Update by hand with the steps in the release notes.`
      )
    }
    migrated = schemasToRestore({ containers: before, config })
    const keep = keptSettings({ containers: before, config })
    if (keep) await writeFile(keepFile, `${JSON.stringify(keep, null, 2)}\n`)
    const keepArg = keep ? keepFile : undefined
    await compose(['config', '--quiet'], keepArg)

    progress('Downloading the new images')
    await compose(['pull', '--quiet', '--policy', 'missing'], keepArg)

    progress('Restarting the services')
    restarted = true
    await compose(['up', '-d', '--pull', 'never', '--remove-orphans'], keepArg)
    // The gateway remembers the addresses of the services it had, and answers 502 for a
    // replaced one until it looks them up again
    await compose(['restart', 'kong'], keepArg).catch(() => {})

    progress('Checking that everything runs')
    await waitForStack(project, 420, downBefore)
    await checkDashboard()
  } catch (error) {
    progress('Going back to the version before', { error: error.message })
    let rolledBack = true
    try {
      await restoreFiles()
      if (restarted) {
        // A tag such as `latest` now names the new image. Point it back at the one that ran.
        for (const { imageRef, imageId } of before) {
          const at = imageRef.lastIndexOf(':')
          if (imageRef.includes('@') || at <= imageRef.lastIndexOf('/')) continue
          const repo = encodeURIComponent(imageRef.slice(0, at))
          const tag = encodeURIComponent(imageRef.slice(at + 1))
          await docker('POST', `/images/${imageId}/tag?repo=${repo}&tag=${tag}`, undefined, {
            allow: [404],
          })
        }
        const oldKeep = existed[keepFile] ? keepFile : undefined
        let restoreError = null
        if (migrated.services.length && backup) {
          // Everything of the version before except the services whose schemas moved on
          await compose(['stop', ...migrated.services], oldKeep).catch(() => {})
          await compose(
            [
              'up',
              '-d',
              '--pull',
              'never',
              '--remove-orphans',
              ...migrated.services.flatMap((service) => ['--scale', `${service}=0`]),
            ],
            oldKeep
          )
          await waitForStack(project, 420, [...downBefore, ...migrated.services])
          // Whatever happens here, the services are started again below
          await restoreSchemas(backup, migrated.schemas).catch((cause) => (restoreError = cause))
        }
        await compose(['up', '-d', '--pull', 'never', '--remove-orphans'], oldKeep)
        await compose(['restart', 'kong'], oldKeep).catch(() => {})
        if (restoreError) throw restoreError
        await waitForStack(project, 420, downBefore)
        if (migrated.services.length && !backup) {
          error.message = `${error.message}. No backup was made before this update, so the database parts of ${migrated.services.join(' and ')} could not be put back; check that they work`
        }
      }
    } catch (rollbackError) {
      rolledBack = false
      error.message = `${error.message}. Going back also failed: ${rollbackError.message}. The files from before are in ${saved}`
    }
    progress('Failed', { error: error.message, rolledBack })
    process.exit(1)
  }

  progress('Updated', { version, alreadyDown: downBefore })
}

main().catch((error) => {
  // Reached only before anything on the server was changed
  progress('Failed', { error: error.message, rolledBack: true })
  process.exit(1)
})

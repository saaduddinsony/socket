// Settings that a service only reads when it starts.
//
// docker-compose.yml starts each service with fixed values. A setting saved in Studio has to
// win over those after every redeploy, so Studio writes it into a file of the service-config
// volume, and the service reads that file after its own values on every start (see the
// service's entrypoint in docker-compose.yml). The file is made from the database, so the
// volume may be lost without losing a setting: Studio writes it again and starts the
// service again. Only the project helper can start a service, through a fixed request.

import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { callProvisioner, ProvisionerError } from './project-stack'
import { SettingsError } from './project-settings'

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

/** The services that read a settings file on start. The helper restarts exactly these. */
export type ConfiguredService = 'storage' | 'realtime'

/**
 * Files besides `<service>.env`. storage-place says where Storage keeps its files, and
 * storage-place.next where a move is heading (provisioner/storage-move.mjs).
 */
export type SettingsFile = 'kong' | 'storage-place' | 'storage-place.next'

export const SERVICE_CONFIG_UNAVAILABLE =
  'This server cannot save this setting yet. Update docker-compose.yml to the current release, which connects Studio to the service, then run docker compose up -d.'

const configDir = () => env.SOCKET_SERVICE_CONFIG_DIR

export function serviceConfigAvailable(): boolean {
  const dir = configDir()
  if (!dir) return false
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

const NAME = /^[A-Z][A-Z0-9_]*$/

/**
 * The file a service's entrypoint reads with the shell's `.` command: one `NAME='value'`
 * per line, sorted, so that the same settings always give the same text.
 */
export function renderEnvFile(values: Record<string, string | number | boolean>): string {
  const lines: string[] = []
  for (const name of Object.keys(values).sort()) {
    const value = String(values[name])
    if (!NAME.test(name)) throw new SettingsError(`"${name}" is not a valid setting name`, 500)
    if (/[\0\r\n]/.test(value)) throw new SettingsError(`${name} must be a single line`)
    lines.push(`${name}='${value.replace(/'/g, `'\\''`)}'`)
  }
  return lines.length ? lines.join('\n') + '\n' : ''
}

/** The values of a settings file, or undefined when it does not exist. */
export function readServiceFile(name: SettingsFile): Record<string, string> | undefined {
  if (!serviceConfigAvailable()) return undefined
  let text: string
  try {
    text = readFileSync(path.join(configDir()!, `${name}.env`), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const values: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)='(.*)'$/.exec(line)
    if (match) values[match[1]] = match[2].replaceAll(`'\\''`, `'`)
  }
  return values
}

export function removeServiceFile(name: SettingsFile) {
  rmSync(path.join(configDir()!, `${name}.env`), { force: true })
}

const envPath = (service: ConfiguredService) => path.join(configDir()!, `${service}.env`)
const pendingPath = (service: ConfiguredService) =>
  path.join(configDir()!, `${service}.restart-pending`)

function readCurrent(service: ConfiguredService): string {
  try {
    return readFileSync(envPath(service), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/**
 * Writes a settings file that its service reads at its own next start, without starting
 * the service again. Returns false where this server has no settings folder yet.
 */
export function writeServiceFile(
  name: SettingsFile,
  values: Record<string, string | number | boolean>
): boolean {
  if (!serviceConfigAvailable()) return false
  const wanted = renderEnvFile(values)
  const target = path.join(configDir()!, `${name}.env`)
  let current: string | undefined
  try {
    current = readFileSync(target, 'utf8')
  } catch {
    current = undefined
  }
  if (current === wanted) return true
  const partial = `${target}.partial`
  writeFileSync(partial, wanted, { mode: 0o644 })
  renameSync(partial, target)
  return true
}

export async function restartService(service: ConfiguredService) {
  await callProvisioner('POST', `/services/${service}/restart`)
}

/**
 * Makes a service run with these values: writes its file when it differs and starts the
 * service again. A restart that failed is tried again on the next call.
 * @returns whether the service was started again
 */
export async function applyServiceEnv(
  service: ConfiguredService,
  values: Record<string, string | number | boolean>
): Promise<boolean> {
  if (!serviceConfigAvailable()) throw new SettingsError(SERVICE_CONFIG_UNAVAILABLE, 503)

  const wanted = renderEnvFile(values)
  if (wanted !== readCurrent(service)) {
    // The mark first: a crash between the two steps must not leave a new file unread
    writeFileSync(pendingPath(service), new Date().toISOString())
    const partial = `${envPath(service)}.partial`
    // Other services read this folder as other users
    writeFileSync(partial, wanted, { mode: 0o644 })
    renameSync(partial, envPath(service))
  }
  if (!existsSync(pendingPath(service))) return false

  try {
    await restartService(service)
  } catch (error) {
    const reason = error instanceof ProvisionerError ? error.message : String(error)
    throw new SettingsError(
      `The setting is saved, but the ${service} service could not be started again (${reason}). It takes effect at the service's next start.`,
      503
    )
  }
  rmSync(pendingPath(service), { force: true })
  return true
}

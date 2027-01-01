// Where a project's Storage service reads the settings saved in Studio when it starts.
//
// The default project's are files of the volume service-config, which Studio writes itself
// (service-config.ts). Another project's are in a small volume of its own that only the
// project helper reaches (provisioner/storage-settings.mjs). A project on a joined server
// takes them through that server's agent.

import { callCluster, ClusterError } from './cluster'
import { SettingsError } from './project-settings'
import { callProvisioner, currentStack, ProvisionerError } from './project-stack'
import {
  applyServiceEnv,
  readServiceFile,
  removeServiceFile,
  renderEnvFile,
  restartService,
  SERVICE_CONFIG_UNAVAILABLE,
  serviceConfigAvailable,
  writeServiceFile,
} from './service-config'

type Values = Record<string, string | number | boolean>
/** Says where Storage keeps its files, and where a move is heading. See storage-place.ts. */
export type PlaceFile = 'storage-place' | 'storage-place.next'

/** What the helper said, as an answer that a person can act on. */
function asSettingsError(error: unknown) {
  if (error instanceof ProvisionerError || error instanceof ClusterError) {
    return new SettingsError(error.message, error.status)
  }
  return error
}

const helperPath = () => `/projects/${currentStack().ref}/storage-settings`

async function readHelperFiles() {
  try {
    const { files } = await callProvisioner<{ files: Record<string, string> }>('GET', helperPath())
    return files
  } catch (error) {
    throw asSettingsError(error)
  }
}

async function writeHelperFile(name: string, text: string, restart: boolean) {
  try {
    await callProvisioner('POST', helperPath(), { files: { [name]: text }, restart })
  } catch (error) {
    throw asSettingsError(error)
  }
}

const parseEnvFile = (text: string) => {
  const values: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)='(.*)'$/.exec(line)
    if (match) values[match[1]] = match[2].replaceAll(`'\\''`, `'`)
  }
  return Object.keys(values).length ? values : undefined
}

/** Throws the reason when this server cannot save settings for the current project at all. */
export function assertStorageSettingsAvailable() {
  if (currentStack().kind === 'default' && !serviceConfigAvailable()) {
    throw new SettingsError(SERVICE_CONFIG_UNAVAILABLE, 503)
  }
}

/** What a joined server was last sent, so that it is not asked again every minute. */
const sent = new Map<string, string>()

/**
 * Makes the current project's Storage run with these values, on top of those it was created
 * with. Does nothing when it already does.
 * @returns whether the service was started again
 */
export async function applyStorageEnv(values: Values): Promise<boolean> {
  const stack = currentStack()
  if (stack.kind === 'default') return applyServiceEnv('storage', values)

  const wanted = renderEnvFile(values)
  if (stack.serverId) {
    const mark = `${stack.serverId}:${wanted}`
    if (sent.get(stack.ref) === mark) return false
    try {
      const { changed } = await callCluster<{ changed: boolean }>(
        'POST',
        `/servers/${stack.serverId}/projects/${stack.ref}/storage-settings`,
        { content: wanted },
        { timeoutMs: 220_000 }
      )
      sent.set(stack.ref, mark)
      return changed
    } catch (error) {
      if (error instanceof ClusterError && error.status === 404) {
        throw new SettingsError(
          'The joined server this project runs on cannot take this setting yet. Update Socket on that server, then save again.',
          409
        )
      }
      throw asSettingsError(error)
    }
  }

  const files = await readHelperFiles()
  if (files.storage === wanted) return false
  await writeHelperFile('storage', wanted, true)
  return true
}

/** The values of a place file, or undefined when there is none. */
export async function readPlaceFile(name: PlaceFile): Promise<Record<string, string> | undefined> {
  if (currentStack().kind === 'default') return readServiceFile(name)
  return parseEnvFile((await readHelperFiles())[name] ?? '')
}

export async function writePlaceFile(name: PlaceFile, values: Values): Promise<void> {
  if (currentStack().kind === 'default') writeServiceFile(name, values)
  else await writeHelperFile(name, renderEnvFile(values), false)
}

export async function removePlaceFile(name: PlaceFile): Promise<void> {
  if (currentStack().kind === 'default') removeServiceFile(name)
  else await writeHelperFile(name, '', false)
}

/** Starts Storage again, so that it reads its files. */
export async function restartStorage(values: Record<string, string>): Promise<void> {
  if (currentStack().kind === 'default') return restartService('storage')
  await writeHelperFile('storage-place', renderEnvFile(values), true)
}

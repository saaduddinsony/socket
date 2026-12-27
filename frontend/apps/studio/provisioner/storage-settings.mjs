// The settings of a project's Storage service that Studio saves: upload size, S3 access key,
// key for links, and where the files are. Pure: server.mjs does what is decided here.
//
// Storage reads them from files when it starts, after the values it was created with (see
// the entrypoint of `storage` in docker-compose.yml). The default project's files are in the
// volume service-config, which Studio writes itself. Every other project has a small volume
// of its own, so that no project's Storage can read the keys of another. Studio cannot reach
// those volumes, so the helper writes them.

import { containerWithEnv, projectNames, SETTINGS_FOLDER } from './spec.mjs'

/** The files a request may name. storage-move.mjs says what the last two are for. */
export const SETTINGS_FILES = ['storage', 'storage-place', 'storage-place.next']

const LINE = /^[A-Z][A-Z0-9_]*='(?:[^'\0\r]|'\\'')*'$/

/**
 * Checks what a request wants written. Storage's entrypoint reads the files with the shell,
 * so nothing but `NAME='value'` lines may be in them.
 * @param {unknown} files  the wanted text by file name. '' takes the settings away.
 * @returns {[string, string][]}
 */
export function checkSettingsFiles(files) {
  const entries = Object.entries(files && typeof files === 'object' ? files : {})
  if (!entries.length) throw new Error('No settings were sent')
  for (const [name, text] of entries) {
    if (!SETTINGS_FILES.includes(name)) throw new Error('Not a settings file of Storage')
    if (typeof text !== 'string' || text.length > 65536) throw new Error('The settings are not valid')
    const lines = text.split('\n')
    if (lines.pop() !== '' || lines.some((line) => !LINE.test(line))) {
      throw new Error('The settings are not valid')
    }
  }
  return entries
}

const readsSettings = (info) =>
  JSON.stringify(info?.Config?.Entrypoint ?? []).includes(`${SETTINGS_FOLDER}/storage.env`)

const settingsVolume = (info) =>
  (info?.Mounts ?? []).find((mount) => mount.Destination === SETTINGS_FOLDER)?.Name

/** Whether a Storage container reads saved settings from its project's own volume. */
export const hasSettings = (info) => readsSettings(info) && !!settingsVolume(info)

/**
 * What to create in place of a Storage container that was made before projects had saved
 * settings. It keeps its version, its files and everything it was started with.
 * @param {object} input
 * @param {string} input.ref
 * @param {object} input.existing  `docker inspect` of the project's Storage container
 * @param {object} input.base      `docker inspect` of the default project's
 * @param {string} input.network   the network the default stack shares
 * @returns {{body: object, networks: string[]}}  networks: others it is on as well
 */
export function withSettings({ ref, existing, base, network }) {
  if (!readsSettings(base)) {
    throw new Error(
      'This server cannot save this setting yet. Update docker-compose.yml to the current release and run docker compose up -d.'
    )
  }
  const body = containerWithEnv(existing, {}, network)
  body.Entrypoint = base.Config.Entrypoint
  body.HostConfig.Binds = [
    ...body.HostConfig.Binds.filter((bind) => bind.split(':')[1] !== SETTINGS_FOLDER),
    `${projectNames(ref).storageConfig}:${SETTINGS_FOLDER}:ro`,
  ]
  return {
    body,
    networks: Object.keys(existing.NetworkSettings?.Networks ?? {}).filter(
      (other) => other !== network
    ),
  }
}

/** The text of the one file in a tar archive that Docker sends for a file. */
export function textInTar(tar) {
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512)
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/s, ''), 8)
    if (!Number.isFinite(size)) return null
    const kind = String.fromCharCode(header[156])
    if (kind === '0' || kind === '\0') {
      return tar.subarray(at + 512, at + 512 + size).toString('utf8')
    }
    // A header with a long name or an exact time comes before the file
    at += 512 + Math.ceil(size / 512) * 512
  }
  return null
}

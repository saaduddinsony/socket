// The uploaded files of a project on a joined server, for a backup made on the main one.
//
// The volume with the files is on the other server, so they are read through the project's
// own Storage service, over the link. What was read is kept in a folder of the project's
// backups, laid out as the volume is. From there on a backup of a joined project is made
// like any other. A file never changes (a new upload gets a new version), so only files that
// are new since the last backup travel.

import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const AT_ONCE = 4

/**
 * Where a file goes inside `root`, or null when its row does not name a file. The rows come
 * from the project's database, which its owner can write anything into with SQL.
 */
export function fileTarget(root, { bucket, name, version }) {
  for (const part of [bucket, name, version]) {
    if (typeof part !== 'string' || !part || part.includes('\0')) return null
  }
  if (/[/\\]/.test(bucket) || /[/\\]/.test(version)) return null
  const relative = `${bucket}/${name}/${version}`
  if (relative.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  if (relative.split('/').some((part) => Buffer.byteLength(part) > 255)) return null
  const target = path.join(root, relative)
  return target.startsWith(root + path.sep) ? { relative, target } : null
}

/** An old version is asked for by its ID. Without that, Storage answers with the current one. */
export const objectUrl = (base, { bucket, name, version, old }) =>
  `${base.replace(/\/+$/, '')}/object/${encodeURIComponent(bucket)}/${name.split('/').map(encodeURIComponent).join('/')}${old ? `?versionId=${encodeURIComponent(version)}` : ''}`

async function removeOthers(root, wanted, relative = '') {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => [])
  let left = entries.length
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (await removeOthers(root, wanted, next)) left--
    } else if (!wanted.has(next)) {
      await rm(path.join(root, next), { force: true })
      left--
    }
  }
  if (left > 0 || !relative) return false
  return rmdir(path.join(root, relative)).then(
    () => true,
    () => false
  )
}

/**
 * Makes `root` hold exactly the files the project has now.
 *
 * @param {object} input
 * @param {string} input.base   address of the project's Storage service
 * @param {string} input.key    its service key
 * @param {string} input.root   the folder laid out like the volume
 * @param {{bucket: string, name: string, version: string, size: number | null, old?: boolean}[]} input.files
 * @param {(bytes: number) => Promise<void>} [input.assertRoom]  throws when that much does not fit
 * @returns {Promise<{fetched: number, unknown: string[]}>}
 */
export async function mirrorFiles({ base, key, root, files, assertRoom, fetchFile = fetch }) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const wanted = new Set()
  const missing = []
  const unknown = []
  for (const file of files) {
    const place = fileTarget(root, file)
    if (!place) {
      unknown.push(`${file.bucket}/${file.name}`)
      continue
    }
    wanted.add(place.relative)
    const info = await stat(place.target).catch(() => null)
    if (!info?.isFile()) missing.push({ ...file, ...place })
  }
  await assertRoom?.(missing.reduce((sum, file) => sum + (Number(file.size) || 0), 0))

  let fetched = 0
  const next = async () => {
    for (let file = missing.shift(); file; file = missing.shift()) {
      const response = await fetchFile(objectUrl(base, file), {
        headers: { Authorization: `Bearer ${key}`, apikey: key },
      })
      // Deleted or replaced since the list was read. A new version is on the next list.
      if (response.status === 400 || response.status === 404) {
        await response.body?.cancel()
        wanted.delete(file.relative)
        continue
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new Error(
          `The file ${file.bucket}/${file.name} could not be read from the joined server (${response.status}).`
        )
      }
      await mkdir(path.dirname(file.target), { recursive: true, mode: 0o700 })
      const partial = `${file.target}.socket-partial`
      try {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(partial, { mode: 0o600 }))
        await rename(partial, file.target)
      } catch (error) {
        await rm(partial, { force: true })
        throw new Error(
          `The file ${file.bucket}/${file.name} could not be brought from the joined server: ${error.message}`
        )
      }
      fetched++
    }
  }
  const results = await Promise.allSettled(Array.from({ length: AT_ONCE }, next))
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
  await removeOthers(root, wanted)
  return { fetched, unknown }
}

// Moving a project's own containers to what the installed release would create today.
// Pure: nothing here calls Docker. server.mjs does what the plan says.
import { imageOf, majorOf, POSTGRES_TAGS } from './postgres.mjs'
import { envToMap, mapToEnv } from './spec.mjs'

/** A container description with some settings changed. A value of null removes the setting. */
export function withEnv(body, patch = {}) {
  const env = envToMap(body.Env)
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) env.delete(key)
    else env.set(key, String(value))
  }
  return { ...body, Env: mapToEnv(env) }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * Why a running container is not what the description asks for: 'version' when the image
 * differs, 'settings' when only settings, the start command or the mounts do, null when it
 * matches. A setting the container has and the description does not name is no difference
 * unless it is listed in `removed`: on the same version it is something set on purpose.
 * @param {object | null} info  `docker inspect` of the running container
 * @param {object} body  the description it should match
 * @param {string[]} [removed]  settings the container must not have
 */
export function containerDiffers(info, body, removed = []) {
  if (!info) return null
  if (info.Config.Image !== body.Image) return 'version'
  const now = envToMap(info.Config.Env)
  for (const [key, value] of envToMap(body.Env)) if (now.get(key) !== value) return 'settings'
  if (removed.some((key) => now.has(key))) return 'settings'
  if (!same(info.Config.Cmd, body.Cmd) || !same(info.Config.Entrypoint, body.Entrypoint)) {
    return 'settings'
  }
  const binds = (list) => [...(list || [])].sort()
  if (!same(binds(info.HostConfig?.Binds), binds(body.HostConfig?.Binds))) return 'settings'
  return null
}

/**
 * What has to be recreated, in the order to do it (database first).
 * @param {object} input
 * @param {Record<string, object | null>} input.existing  inspect of the project's containers, by role
 * @param {{role: string, name: string, body: object}[]} input.containers  what the release creates today
 * @param {Record<string, Record<string, string | null>>} [input.coreEnv]  settings the switched-on services add, by role
 */
export function stackUpdatePlan({ existing, containers, coreEnv = {} }) {
  const plan = []
  for (const { role, name, body } of containers) {
    const info = existing[role]
    const patch = coreEnv[role] || {}
    const removed = Object.keys(patch).filter((key) => patch[key] === null)
    let wanted = withEnv(body, patch)
    // A database keeps the memory limit it was given
    if (info?.HostConfig?.Memory && wanted.HostConfig?.Memory) {
      wanted.HostConfig = { ...wanted.HostConfig, Memory: info.HostConfig.Memory }
    }
    const reason = containerDiffers(info, wanted, removed)
    if (!reason) continue
    if (reason === 'settings') {
      // Same version: what else was set on this container stays set
      const extra = {}
      const named = envToMap(wanted.Env)
      for (const [key, value] of envToMap(info.Config.Env)) {
        if (!named.has(key) && !removed.includes(key)) extra[key] = value
      }
      wanted = withEnv(wanted, extra)
    }
    plan.push({ role, name, body: wanted, reason, from: info.Config.Image, to: wanted.Image })
  }
  return plan
}

/** The version each of a project's containers runs, and the one the release would give it. */
export function versionReport(existing, base) {
  const report = {}
  for (const [role, info] of Object.entries(existing)) {
    if (!info || !base[role]) continue
    const current = info.Config.Image
    let wanted = base[role].Config.Image
    // Another major version of Postgres is a move of its own (postgres.mjs), not an update
    const major = role === 'db' ? majorOf(current) : null
    if (major !== majorOf(wanted) && Object.hasOwn(POSTGRES_TAGS, major)) {
      wanted = imageOf(major, wanted)
    }
    report[role] = { current, wanted, outdated: current !== wanted }
  }
  return report
}

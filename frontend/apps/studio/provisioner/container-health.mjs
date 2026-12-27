// What Studio's health checks need to know about the containers of this server.
// Read-only: the container list and each container's state.

import { containerIdentity } from './log-lines.mjs'

/** The state of one container, from Docker's inspect answer. Null for a container that is not Socket's. */
export function containerHealth(info, prefix = 'default-') {
  const identity = containerIdentity(info?.Name || '', prefix)
  if (!identity) return null
  const state = info.State || {}
  return {
    name: String(info.Name).replace(/^\//, ''),
    project: identity.project,
    service: identity.service,
    state: state.Status || 'unknown',
    // Docker reports health only for a service that has a health check
    health: state.Health?.Status || null,
    exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
    restartCount: Number(info.RestartCount) || 0,
    startedAt: state.StartedAt || null,
    // A service that does one job and stops is not restarted by Docker
    runsOnce: (info.HostConfig?.RestartPolicy?.Name || 'no') === 'no',
    outOfMemory: state.OOMKilled === true,
  }
}

export async function listContainerHealth({ docker, inspectContainer, prefix = 'default-' }) {
  const { data } = await docker('GET', '/containers/json?all=true')
  const containers = []
  for (const container of data || []) {
    const name = container.Names?.[0] || ''
    if (!containerIdentity(name, prefix)) continue
    const health = containerHealth(await inspectContainer(container.Id), prefix)
    if (health) containers.push(health)
  }
  return containers.sort((a, b) => a.name.localeCompare(b.name))
}

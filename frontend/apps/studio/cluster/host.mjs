// What a joined server reports about the machine it runs on. All of it is measured here;
// nothing is estimated. A value that cannot be read is null, never a guess.

import fs from 'node:fs'
import os from 'node:os'

import { LINK_PROTOCOL } from './link.mjs'

function readCpuTimes(file = '/proc/stat') {
  try {
    const line = fs.readFileSync(file, 'utf8').split('\n')[0]
    const numbers = line.trim().split(/\s+/).slice(1).map(Number)
    if (numbers.length < 4 || numbers.some((n) => !Number.isFinite(n))) return null
    const idle = numbers[3] + (numbers[4] || 0)
    return { idle, total: numbers.reduce((sum, n) => sum + n, 0) }
  } catch {
    return null
  }
}

/** Share of processor time in use between two readings, 0 to 100, or null. */
export function cpuPercent(before, after) {
  if (!before || !after) return null
  const total = after.total - before.total
  if (total <= 0) return null
  const busy = total - (after.idle - before.idle)
  return Math.min(100, Math.max(0, Math.round((busy / total) * 1000) / 10))
}

export function parseMeminfo(text) {
  const value = (name) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)
    return match ? Number(match[1]) * 1024 : null
  }
  return { total: value('MemTotal'), available: value('MemAvailable') }
}

function readMemory() {
  try {
    const memory = parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'))
    if (memory.total !== null && memory.available !== null) return memory
  } catch {
    // Not Linux, or /proc is hidden: fall through to what Node knows
  }
  return { total: os.totalmem(), available: os.freemem() }
}

function readDisk(dir) {
  try {
    const stats = fs.statfsSync(dir)
    return { total: stats.blocks * stats.bsize, available: stats.bavail * stats.bsize }
  } catch {
    return { total: null, available: null }
  }
}

export function createHostReader({ dataDir, docker, version = process.env.SOCKET_VERSION || '' }) {
  let lastCpu = readCpuTimes()
  let dockerInfo = null
  let dockerInfoAt = 0

  return async function readHost() {
    const cpuNow = readCpuTimes()
    const usage = cpuPercent(lastCpu, cpuNow)
    lastCpu = cpuNow

    // Docker's description of the machine changes rarely; ask once a minute.
    if (docker && Date.now() - dockerInfoAt > 60000) {
      try {
        const { data } = await docker('GET', '/info')
        dockerInfo = data
      } catch {
        dockerInfo = null
      }
      dockerInfoAt = Date.now()
    }

    const memory = readMemory()
    return {
      protocol: LINK_PROTOCOL,
      version,
      hostname: dockerInfo?.Name || null,
      os: dockerInfo?.OperatingSystem || null,
      kernel: dockerInfo?.KernelVersion || os.release(),
      arch: process.arch,
      docker: dockerInfo?.ServerVersion || null,
      containersRunning: dockerInfo?.ContainersRunning ?? null,
      cpu: { cores: os.cpus().length || null, usagePercent: usage, load1: os.loadavg()[0] },
      memory,
      disk: readDisk(dataDir),
      uptimeSeconds: Math.round(os.uptime()),
      at: new Date().toISOString(),
    }
  }
}

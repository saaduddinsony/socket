import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  aiCanReach,
  buildCodeRunner,
  CODE_RUNNER_DIR,
  CODE_RUNNER_IMAGE,
  codeRunnerIsCurrent,
  codeRunnerNames,
  codeRunnerSettings,
} from './code-runner.mjs'

const root = path.join(process.cwd(), '..', '..', '..')
const settings = codeRunnerSettings({})

describe('the code runner of a project', () => {
  it('has no network, no rights and nothing to write to', () => {
    const { HostConfig } = buildCodeRunner('acmeshop', settings).body
    expect(HostConfig).toMatchObject({
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      IpcMode: 'none',
      CapDrop: ['ALL'],
      CapAdd: ['SETUID', 'SETGID', 'KILL', 'CHOWN'],
      SecurityOpt: ['no-new-privileges:true'],
      Binds: ['socket-acmeshop-code-runner:/run/code-runner'],
      Memory: 896 * 1024 * 1024,
      MemorySwap: 896 * 1024 * 1024,
    })
    for (const key of ['Privileged', 'PortBindings', 'Devices', 'PidMode', 'UsernsMode']) {
      expect(HostConfig[key]).toBeUndefined()
    }
  })

  it('is given limits and no secret', () => {
    const { body } = buildCodeRunner('acmeshop', settings)
    expect(body.Env.map((line) => line.split('=')[0])).toEqual([
      'CODE_RUNNER_SECONDS',
      'CODE_RUNNER_MEMORY_MB',
      'CODE_RUNNER_AT_ONCE',
      'CODE_RUNNER_PER_HOUR',
    ])
    expect(body.NetworkingConfig).toBeUndefined()
    expect(body.ExposedPorts).toBeUndefined()
  })

  it('keeps the limits between their bounds', () => {
    expect(
      codeRunnerSettings({ SOCKET_CODE_MEMORY_MB: '1', SOCKET_CODE_AT_ONCE: '50', SOCKET_CODE_SECONDS: 'x' })
    ).toMatchObject({ memoryMb: 256, atOnce: 4, seconds: 30 })
  })

  it('refuses a name that is not a project ref', () => {
    for (const bad of ['', 'abc', '../x', 'Acme', undefined]) {
      expect(() => codeRunnerNames(bad)).toThrow()
    }
  })

  it('is replaced when its image, its limits or its walls are not today\'s', () => {
    const { body } = buildCodeRunner('acmeshop', settings)
    const info = { Config: { Image: body.Image, Labels: body.Labels }, HostConfig: body.HostConfig }
    expect(codeRunnerIsCurrent(info, 'acmeshop', settings)).toBe(true)
    expect(codeRunnerIsCurrent(info, 'acmeshop', { ...settings, seconds: 5 })).toBe(false)
    expect(codeRunnerIsCurrent(info, 'acmeshop', { ...settings, image: 'x:2' })).toBe(false)
    const open = { ...info, HostConfig: { ...info.HostConfig, NetworkMode: 'bridge' } }
    expect(codeRunnerIsCurrent(open, 'acmeshop', settings)).toBe(false)
  })

  it('knows an AI service that was started before it', () => {
    const mount = { Name: 'socket-default-code-runner', Destination: CODE_RUNNER_DIR }
    expect(aiCanReach({ Mounts: [mount] }, 'default')).toBe(true)
    expect(aiCanReach({ Mounts: [mount] }, 'acmeshop')).toBe(false)
    expect(aiCanReach({ Mounts: [] }, 'default')).toBe(false)
    expect(aiCanReach(null, 'default')).toBe(false)
  })
})

describe('the names that have to agree', () => {
  it('uses the image that code-runner/VERSION names', () => {
    const version = readFileSync(path.join(root, 'code-runner', 'VERSION'), 'utf8').trim()
    expect(CODE_RUNNER_IMAGE.split(':').pop()).toBe(version)
  })

  it('shares the volume that docker-compose.yml gives to the default AI service, read-only', () => {
    const compose = readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')
    expect(compose.split(`- code-runner:${CODE_RUNNER_DIR}:ro`)).toHaveLength(3)
    expect(compose).toContain(`  code-runner:\n    name: ${codeRunnerNames('default').volume}\n`)
  })
})

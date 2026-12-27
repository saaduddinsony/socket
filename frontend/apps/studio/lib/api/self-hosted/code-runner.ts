// The code runner of a project, as the dashboard sees it: whether agents may run programs.
//
// It is a container of its own that the project helper starts when someone switches it on.
// Nothing about it is kept in a table, so a restored backup or a change to Socket's records
// can't switch it on. See provisioner/code-runner.mjs and code-runner/README.md.

import { poolerRef } from './pooler'
import {
  callProvisioner,
  currentStack,
  provisionerConfigured,
  ProvisionerError,
} from './project-stack'

export type CodeRunnerStatus = {
  /** False when this project cannot have one; `reason` says why */
  available: boolean
  reason: string | null
  enabled: boolean
  state: 'off' | 'starting' | 'running' | 'unhealthy' | 'stopped' | 'failed'
  /** What is being done while it starts */
  step: string | null
  error: string | null
  /** The AI service was started before the code runner existed and has to be updated first */
  aiOutdated: boolean
  limits: { seconds: number; memoryMb: number; atOnce: number; perHour: number } | null
}

type HelperStatus = {
  enabled: boolean
  state: string
  health: string | null
  job: { state: 'running' | 'failed'; step: string; error?: string } | null
  limits: CodeRunnerStatus['limits']
  ai: 'connected' | 'outdated' | 'missing'
}

export class CodeRunnerError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

const NEEDS_UPDATE =
  'This server has no code runner yet. Update Socket to the current release, and it appears here.'

const unavailable = (reason: string): CodeRunnerStatus => ({
  available: false,
  reason,
  enabled: false,
  state: 'off',
  step: null,
  error: null,
  aiOutdated: false,
  limits: null,
})

export function describeCodeRunner(helper: HelperStatus): CodeRunnerStatus {
  const starting = helper.job?.state === 'running'
  const state = (): CodeRunnerStatus['state'] => {
    if (starting) return 'starting'
    if (helper.job?.state === 'failed' && !helper.enabled) return 'failed'
    if (!helper.enabled) return 'off'
    if (helper.state === 'restarting') return 'unhealthy'
    if (helper.state !== 'running') return 'stopped'
    if (helper.health === 'starting') return 'starting'
    return helper.health === 'unhealthy' ? 'unhealthy' : 'running'
  }
  const missing = helper.ai === 'missing' && !helper.enabled
  return {
    available: !missing,
    reason: missing ? 'Switch on the AI service of this project first.' : null,
    enabled: helper.enabled || starting,
    state: state(),
    step: starting ? helper.job!.step : null,
    error: helper.job?.state === 'failed' ? (helper.job.error ?? 'It did not start') : null,
    aiOutdated: helper.ai === 'outdated',
    limits: helper.limits
      ? {
          seconds: helper.limits.seconds,
          memoryMb: helper.limits.memoryMb,
          atOnce: helper.limits.atOnce,
          perHour: helper.limits.perHour,
        }
      : null,
  }
}

async function ask(method: 'GET' | 'POST' | 'DELETE') {
  try {
    return await callProvisioner<HelperStatus>(method, `/code-runner/${poolerRef()}`)
  } catch (error) {
    if (error instanceof ProvisionerError) {
      // A helper from before the code runner answers "Not found" to its address
      if (error.status === 404 && error.message === 'Not found') {
        throw new CodeRunnerError(503, NEEDS_UPDATE)
      }
      throw new CodeRunnerError(error.status, error.message)
    }
    throw error
  }
}

const onJoinedServer = () => !!currentStack().serverId
const NOT_ON_JOINED = 'This project runs on another server, where the AI service is not available.'

export async function getCodeRunnerStatus(): Promise<CodeRunnerStatus> {
  if (onJoinedServer()) return unavailable(NOT_ON_JOINED)
  if (!provisionerConfigured()) return unavailable(NEEDS_UPDATE)
  try {
    return describeCodeRunner(await ask('GET'))
  } catch (error) {
    if (error instanceof CodeRunnerError && error.status === 503) return unavailable(error.message)
    throw error
  }
}

export async function setCodeRunner(enabled: boolean): Promise<CodeRunnerStatus> {
  if (onJoinedServer()) throw new CodeRunnerError(409, NOT_ON_JOINED)
  return describeCodeRunner(await ask(enabled ? 'POST' : 'DELETE'))
}

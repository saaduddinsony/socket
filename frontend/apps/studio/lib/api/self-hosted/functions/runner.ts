// Talking to a project's functions service: is it there, call a function, run schedules.

import { getProjectStack } from '../metadata'
import { currentStack, type ProjectStack } from '../project-stack'
import {
  claimScheduleRun,
  listEnabledSchedules,
  recordScheduleResult,
  type FunctionSchedule,
} from './store'
import { isScheduleDue } from './validate'

export type FunctionsStatus = {
  /** The service answered through the gateway */
  running: boolean
  /** It has read the project's functions from Studio at least once */
  loaded: boolean
  /** Why not, in words for the page */
  reason:
    | 'ok'
    | 'not_installed'
    | 'not_running'
    | 'other_project'
    | 'switched_off'
    | 'joined_server'
  message: string
  /** Where clients call a function */
  url: string
}

export function functionsUrl(stack: ProjectStack = currentStack()): string {
  return `${stack.publicUrl || stack.apiUrl}/functions/v1`
}

/** Whether the project's functions service answers, asked the way a client would reach it */
export async function functionsStatus(
  stack: ProjectStack = currentStack()
): Promise<FunctionsStatus> {
  const url = functionsUrl(stack)
  const no = (reason: FunctionsStatus['reason'], message: string): FunctionsStatus => ({
    running: false,
    loaded: false,
    reason,
    message,
    url,
  })
  // The first project's service belongs to the server. Every other project has a switch.
  if (stack.kind === 'stack' && stack.services.functions !== true) {
    return stack.serverId
      ? no('joined_server', 'Server functions run for projects on the main server only.')
      : no('switched_off', 'Server functions are switched off for this project.')
  }
  const installed =
    stack.kind === 'default'
      ? 'This server runs a Socket version without the functions service. Update Socket or redeploy it from the current docker-compose.yml.'
      : 'The gateway has no address for the functions of this project yet.'
  try {
    const response = await fetch(`${stack.apiUrl}/functions/v1/_internal/health`, {
      headers: { apikey: stack.anonKey },
      signal: AbortSignal.timeout(4000),
    })
    const body = (await response.json().catch(() => null)) as {
      status?: string
      project?: string
      loaded?: boolean
    } | null
    if (response.ok && body?.status === 'ok') {
      // A gateway route that points at another project's service would run the wrong code
      if (body.project !== stack.ref) {
        return no('other_project', 'The gateway sends this project to another functions service.')
      }
      return { running: true, loaded: body.loaded === true, reason: 'ok', message: '', url }
    }
    // No route for functions: the default gateway answers 404, a project's own gateway
    // falls through to a route that asks for a key
    if (response.status === 404 || (stack.kind !== 'default' && response.status < 500)) {
      return no('not_installed', installed)
    }
    return no('not_running', 'The functions service is not answering. It may still be starting.')
  } catch {
    return no('not_running', 'The functions service is not answering. It may still be starting.')
  }
}

export type InvokeResult = {
  status: number
  headers: Record<string, string>
  body: string
  truncated: boolean
  duration_ms: number
}

const MAX_SHOWN_BODY = 256 * 1024
export const INVOKE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

/** Calls a function through the gateway, as a client would, and returns what it answered */
export async function invokeFunction(
  stack: ProjectStack,
  slug: string,
  options: {
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string | null
    /** `anon`, `service`, or `none` for a call without a key */
    key?: 'anon' | 'service' | 'none'
    timeoutMs?: number
  } = {}
): Promise<InvokeResult> {
  const method = INVOKE_METHODS.includes(options.method ?? '') ? options.method! : 'POST'
  const key =
    options.key === 'none' ? null : options.key === 'anon' ? stack.anonKey : stack.serviceKey
  // Only a path inside the function: nothing that could name another host or function
  const path =
    /^\/[^\s]*$/.test(options.path ?? '') && !options.path!.includes('..') ? options.path! : ''
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (/^[A-Za-z0-9-]{1,64}$/.test(name) && typeof value === 'string' && !/[\r\n]/.test(value)) {
      headers[name] = value
    }
  }
  if (key) {
    headers.apikey = key
    headers.Authorization = `Bearer ${key}`
  }
  const hasBody = !['GET', 'OPTIONS'].includes(method) && typeof options.body === 'string'
  if (hasBody && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json'
  }

  const started = Date.now()
  const response = await fetch(`${stack.apiUrl}/functions/v1/${slug}${path}`, {
    method,
    headers,
    body: hasBody ? options.body! : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 160_000),
    redirect: 'manual',
  })
  const text = await response.text()
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: text.slice(0, MAX_SHOWN_BODY),
    truncated: text.length > MAX_SHOWN_BODY,
    duration_ms: Date.now() - started,
  }
}

async function runSchedule(schedule: FunctionSchedule): Promise<void> {
  // Whoever changes last_run_at first runs it, so two overlapping ticks cannot both
  if (!(await claimScheduleRun(schedule.id, schedule.last_run_at))) return
  try {
    const stack = await getProjectStack(schedule.project_ref)
    if (stack.ref !== schedule.project_ref) throw new Error('The project no longer has its own API')
    const result = await invokeFunction(stack, schedule.slug, {
      method: 'POST',
      key: 'service',
      headers: { 'x-socket-schedule': schedule.id },
      body: JSON.stringify(schedule.body ?? {}),
    })
    await recordScheduleResult(
      schedule.id,
      result.status,
      result.status >= 400 ? result.body.slice(0, 500) : null
    )
  } catch (error) {
    await recordScheduleResult(schedule.id, null, (error as Error)?.message ?? 'The call failed')
  }
}

/** Called every minute by the scheduler. Runs do not wait for each other. */
export async function runFunctionSchedulesIfDue(now = new Date()): Promise<number> {
  const schedules = await listEnabledSchedules()
  const due = schedules.filter((schedule) =>
    isScheduleDue(schedule.cron, new Date(schedule.last_run_at ?? schedule.created_at), now)
  )
  for (const schedule of due) {
    runSchedule(schedule).catch((error) =>
      console.error(`Scheduled run of function ${schedule.slug} failed:`, error)
    )
  }
  return due.length
}

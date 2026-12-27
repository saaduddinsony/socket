// Pipelines that do not send their changes, for the health checks and their Issues list.

import type { StuckPipeline } from '../health-checks'
import { runnerOf, stackOf } from './manager'
import { configOf, listRows, type PipelineRow } from './store'

/** What is wrong with a pipeline and since when, or null when nothing is */
export function stuckState(
  row: PipelineRow,
  runner: { failingSince: number | null } | undefined,
  now = Date.now()
): Pick<StuckPipeline, 'state' | 'since'> | null {
  if (row.phase === 'ended') return { state: 'ended', since: now }
  if (!row.enabled) return null
  // One whose password cannot be read is never started
  if (!runner) return configOf(row) ? null : { state: 'locked', since: now }
  // Started a moment ago, with the message that the Studio before this one left
  const since = runner.failingSince ?? (row.message ? now : null)
  return since === null ? null : { state: 'failing', since }
}

export async function listStuckPipelines(): Promise<StuckPipeline[]> {
  const stuck: StuckPipeline[] = []
  for (const row of await listRows()) {
    const state = stuckState(row, runnerOf(row.id))
    if (!state) continue
    // A project that is paused or deleted has its pipelines stopped on purpose
    if (typeof (await stackOf(row.project_ref)) === 'string') continue
    stuck.push({ id: row.id, name: row.name, project: row.project_ref, ...state })
  }
  return stuck
}

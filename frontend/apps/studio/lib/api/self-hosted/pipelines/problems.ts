// Pipelines that need a person, in the form the Issues list takes. That list comes with
// pull request 34: its scheduler step passes these findings along with its own.

import { listRows, type PipelineRow } from './store'

export type PipelineProblem = {
  /** The same for as long as the problem lasts */
  key: string
  check: 'pipelines'
  severity: 'critical' | 'warning'
  title: string
  detail: string
  projectRef: string | null
  /** With :ref for the project */
  link: string
}

export function pipelineProblem(row: PipelineRow): PipelineProblem | null {
  const hasEnded = row.phase === 'ended'
  if (!hasEnded && (!row.enabled || !row.message)) return null
  return {
    key: `pipelines:${row.id}:${hasEnded ? 'ended' : 'failing'}`,
    check: 'pipelines',
    severity: hasEnded ? 'critical' : 'warning',
    title: hasEnded
      ? `The pipeline ${row.name} stopped sending changes`
      : `The pipeline ${row.name} cannot send its changes`,
    detail: row.message ?? 'It has to start over',
    projectRef: row.project_ref === 'default' ? null : row.project_ref,
    link: '/project/:ref/database/pipelines',
  }
}

export async function listPipelineProblems(): Promise<PipelineProblem[]> {
  return (await listRows()).flatMap((row) => pipelineProblem(row) ?? [])
}

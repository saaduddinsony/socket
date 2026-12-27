import type { ProjectCopy } from '@/data/projects/project-copy-query'

const STEPS: { key: ProjectCopy['step']; label: string }[] = [
  { key: 'project', label: 'Start the new project' },
  { key: 'backup', label: 'Read this project' },
  { key: 'data', label: 'Fill the new project' },
  { key: 'settings', label: 'Copy functions and settings' },
]

export type CopyStepState = {
  key: ProjectCopy['step']
  label: string
  state: 'waiting' | 'running' | 'done'
  percent: number | null
}

/** The steps of a copy that is under way, with where it is. */
export function copyStepStates(copy: Pick<ProjectCopy, 'step' | 'percent'>): CopyStepState[] {
  const at = STEPS.findIndex((step) => step.key === copy.step)
  return STEPS.map((step, index) => ({
    ...step,
    state: index < at ? 'done' : index === at ? 'running' : 'waiting',
    percent: index === at ? copy.percent : null,
  }))
}

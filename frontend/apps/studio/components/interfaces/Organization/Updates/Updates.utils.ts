import type { UpdateJob } from '@/lib/api/self-hosted/updates'

export type ProgressStep = { label: string; done: boolean }

/** The steps of a running update: the finished ones, then the one in progress. */
export function progressSteps(job: UpdateJob | undefined, reconnecting: boolean): ProgressStep[] {
  const labels: string[] = []
  for (const { step } of job?.steps ?? []) {
    if (!labels.includes(step)) labels.push(step)
  }
  if (job?.step && !labels.includes(job.step)) labels.push(job.step)

  const steps = labels.map((label, index) => ({ label, done: index < labels.length - 1 }))
  // Studio itself is restarting, so nobody can report the step
  if (reconnecting) {
    return [
      ...steps.map((step) => ({ ...step, done: true })),
      { label: 'Waiting for Socket to come back', done: false },
    ]
  }
  return steps
}

/** The headline of a failed update: what state the server is in now. */
export function describeFailure(job: UpdateJob, currentVersion: string | null) {
  const target = job.version ? `to ${job.version} ` : ''
  if (job.rolledBack === false) {
    return `The update ${target}failed and going back did not work. Check the server.`
  }
  if (job.rolledBack === null || job.rolledBack === undefined) {
    return `The update ${target}stopped before it finished. Check that everything runs.`
  }
  return `The update ${target}did not work. Socket ${
    currentVersion ? `is still on version ${currentVersion}` : 'runs the version it had'
  }.`
}

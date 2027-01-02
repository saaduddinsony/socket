const shared = globalThis as unknown as { __socketSigningTurns?: Map<string, Promise<unknown>> }
const queues = (shared.__socketSigningTurns ??= new Map<string, Promise<unknown>>())

/**
 * One change of a project's keys at a time, a person's or the scheduler's. Whatever else starts a
 * project's services again takes its turn here too, because a change of keys does not go through
 * while something else is being done to the project.
 */
export function alone<T>(ref: string, run: () => Promise<T>): Promise<T> {
  const turn = (queues.get(ref) ?? Promise.resolve()).then(run, run)
  queues.set(ref, turn)
  void turn
    .catch(() => {})
    .then(() => {
      if (queues.get(ref) === turn) queues.delete(ref)
    })
  return turn
}

export const isChanging = (ref: string) => queues.has(ref)

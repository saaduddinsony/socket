import { runBackupIfDue } from './backups'

const TICK = 60 * 1000

const shared = globalThis as unknown as { __socketScheduler?: NodeJS.Timeout }

/** Background jobs of a self-hosted Studio. Started once, by `instrumentation.ts`. */
export function startScheduler() {
  if (shared.__socketScheduler) return

  shared.__socketScheduler = setInterval(() => {
    runBackupIfDue().catch((error) => console.error('Scheduled backup failed:', error))
  }, TICK)
  shared.__socketScheduler.unref()
}

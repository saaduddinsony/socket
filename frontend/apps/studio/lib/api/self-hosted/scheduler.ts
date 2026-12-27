import { runBackupIfDue } from './backups'
import { runHealthChecks } from './health'
import { runLogDrains } from './log-drains'
import { runProjectBackupsIfDue, syncProjectStacks } from './metadata'
import { recordSample } from './metrics'
import { loadSignedOutSessions } from './signed-out-sessions'

const TICK = 60 * 1000
const LOG_DRAIN_TICK = 15 * 1000

const shared = globalThis as unknown as { __socketScheduler?: NodeJS.Timeout }

/** Background jobs of a self-hosted Studio. Started once, by `instrumentation.ts`. */
export function startScheduler() {
  if (shared.__socketScheduler) return

  const loadSignedOut = () =>
    loadSignedOutSessions().catch((error) =>
      console.error('Could not read the signed-out sessions:', error)
    )
  // Right away too: a session that was signed out must not work again after a restart
  loadSignedOut()

  shared.__socketScheduler = setInterval(() => {
    loadSignedOut()
    runBackupIfDue().catch((error) => console.error('Scheduled backup failed:', error))
    runProjectBackupsIfDue().catch((error) =>
      console.error('Scheduled project backups failed:', error)
    )
    recordSample().catch((error) => console.error('Could not record metrics:', error))
    runHealthChecks().catch((error) => console.error('Could not run the health checks:', error))
    syncProjectStacks().catch((error) =>
      console.error('Could not check the project stacks:', error)
    )
  }, TICK)
  shared.__socketScheduler.unref()

  // Logs are sent on to other tools more often than once a minute
  setInterval(() => {
    runLogDrains().catch((error) => console.error('Could not send logs on:', error))
  }, LOG_DRAIN_TICK).unref()
}

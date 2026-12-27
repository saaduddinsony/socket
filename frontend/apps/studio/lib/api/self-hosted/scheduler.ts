import { dropSafetyCopyIfDue, runBackupIfDue, runPitrTickIfDue } from './backups'
import { runProjectBackupsIfDue, syncProjectStacks } from './metadata'
import { recordSample } from './metrics'
import { loadSignedOutSessions } from './signed-out-sessions'

const TICK = 60 * 1000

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
    // One after the other: a project runs one backup job at a time
    runBackupIfDue()
      .catch((error) => console.error('Scheduled backup failed:', error))
      .then(() => runPitrTickIfDue())
      .catch((error) => console.error('Could not look after the saved changes:', error))
    dropSafetyCopyIfDue().catch((error) =>
      console.error('Could not remove the data kept from before a restore:', error)
    )
    runProjectBackupsIfDue().catch((error) =>
      console.error('Scheduled project backups failed:', error)
    )
    recordSample().catch((error) => console.error('Could not record metrics:', error))
    syncProjectStacks().catch((error) =>
      console.error('Could not check the project stacks:', error)
    )
  }, TICK)
  shared.__socketScheduler.unref()
}

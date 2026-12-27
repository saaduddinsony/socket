import { runBackupIfDue } from './backups'
import { runProjectBackupsIfDue, syncProjectStacks } from './metadata'
import { recordSample } from './metrics'
import { syncPipelines } from './pipelines/manager'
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

  const runPipelines = () =>
    syncPipelines().catch((error) => console.error('Could not look after the pipelines:', error))
  // Right away too: pipelines go on where they were when Studio starts again
  runPipelines()

  shared.__socketScheduler = setInterval(() => {
    loadSignedOut()
    runPipelines()
    runBackupIfDue().catch((error) => console.error('Scheduled backup failed:', error))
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

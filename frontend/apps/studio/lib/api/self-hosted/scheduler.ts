import { runBackupIfDue } from './backups'
import { refreshProjectThirdPartyKeys, runProjectBackupsIfDue, syncProjectStacks } from './metadata'
import { recordSample } from './metrics'
import { loadSignedOutSessions } from './signed-out-sessions'
import { refreshThirdPartyKeys } from './third-party-auth'

const TICK = 60 * 1000
/** How often the keys of third-party auth providers are looked at, in ticks */
const KEYS_EVERY = 10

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

  let ticks = 0
  shared.__socketScheduler = setInterval(() => {
    if (ticks++ % KEYS_EVERY === 0) {
      refreshThirdPartyKeys().catch((error) =>
        console.error('Could not refresh the keys of third-party auth providers:', error)
      )
      refreshProjectThirdPartyKeys().catch((error) =>
        console.error('Could not refresh the keys of third-party auth providers:', error)
      )
    }
    loadSignedOut()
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

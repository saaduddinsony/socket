import { runLimits } from './operator/tick'
import { dropSafetyCopyIfDue, runBackupIfDue, runPitrTickIfDue } from './backups'
import { syncCustomDomains, writeAuthAddresses } from './custom-domains'
import { failAbandonedBranches } from './branching/branches'
import { syncAllPullRequests } from './branching/pull-requests'
import { runFunctionSchedulesIfDue } from './functions/runner'
import { runHealthChecks } from './health'
import { runLogDrains } from './log-drains'
import { syncCopies } from './copies'
import {
  getSocketProjects,
  listRunningStacks,
  prepareProjectDatabases,
  refreshProjectThirdPartyKeys,
  runProjectBackupsIfDue,
  syncGatewayKeys,
  syncProjectStacks,
} from './metadata'
import { recordSample } from './metrics'
import { runMySQLSyncsIfDue } from './mysql-connectors'
import { protectRecordsIfDue, settleAuthSettingsIfDue } from './protect-records'
import { failAbandonedCopies } from './project-copy'
import { hasOwnStack, stackOfProject } from './project-stack'
import { runWebhooksIfDue } from './platform-webhooks/deliver'
import { syncPipelines } from './pipelines/manager'
import { projectsWithSecrets } from './integrations/secrets'
import { loadSignedOutSessions } from './signed-out-sessions'
import { assignSavedQueries } from './saved-queries'
import { syncSavedSettings } from './saved-settings'
import { pruneAuditLog } from './team/audit'
import { refreshThirdPartyKeys } from './third-party-auth'

const TICK = 60 * 1000
/** How often the keys of third-party auth providers are looked at, in ticks */
const KEYS_EVERY = 10
const LOG_DRAIN_TICK = 15 * 1000
/** How often every project's database is looked at, for SQL of its owner and of read-only logins, in ticks */
const DATABASES_EVERY = 5
const DATABASES_RETRY = 10 * 1000

// A restarted gateway has forgotten the API keys made in the dashboard until it is told again
const GATEWAY_TICK = 10 * 1000

const shared = globalThis as unknown as {
  __socketScheduler?: NodeJS.Timeout
  __socketGatewayTick?: NodeJS.Timeout
}

async function syncDomains() {
  const projects = await getSocketProjects()
  await writeAuthAddresses(projects.filter(hasOwnStack).map(stackOfProject))
  await syncCustomDomains()
}

/** The engine behind this is large, so a server that never connected Stripe never loads it. */
async function syncStripe() {
  if (projectsWithSecrets('stripe').length === 0) return
  const { runStripeSyncIfDue } = await import('./integrations/stripe')
  await runStripeSyncIfDue()
}

/** Background jobs of a self-hosted Studio. Started once, by `instrumentation.ts`. */
export function startScheduler() {
  if (shared.__socketScheduler) return

  const loadSignedOut = () =>
    loadSignedOutSessions().catch((error) =>
      console.error('Could not read the signed-out sessions:', error)
    )
  // Right away too: a session that was signed out must not work again after a restart
  loadSignedOut()

  const protectRecords = () => {
    protectRecordsIfDue().catch((error) =>
      console.error("Could not seal Socket's own records yet:", error)
    )
    settleAuthSettingsIfDue().catch((error) =>
      console.error('Could not rename the saved sign-in settings yet:', error)
    )
  }
  protectRecords()

  const runPipelines = () =>
    syncPipelines().catch((error) => console.error('Could not look after the pipelines:', error))
  // Right away too: pipelines go on where they were when Studio starts again
  runPipelines()

  // Once: queries from before every project had a list of its own
  const settleQueries = () =>
    assignSavedQueries().catch((error) =>
      console.error('Could not look at the older saved queries yet:', error)
    )
  settleQueries()

  let ticks = 0
  let databaseTicks = 0
  const prepareDatabases = () => {
    prepareProjectDatabases().catch((error) => {
      console.error('Could not prepare the databases yet:', error)
      // After an update the database tools can still be starting
      databaseTicks = 1
      setTimeout(prepareDatabases, DATABASES_RETRY).unref()
    })
  }
  prepareDatabases()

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
    runPipelines()
    protectRecords()
    settleQueries()
    // Once a day: audit entries older than a year go
    if (ticks % (24 * 60) === 1) {
      pruneAuditLog().catch((error) => console.error('Could not tidy the audit log:', error))
    }
    if (++databaseTicks % DATABASES_EVERY === 0) prepareDatabases()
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
    listRunningStacks()
      .catch(() => [])
      .then((stacks) => recordSample(stacks).then((sample) => runLimits(stacks, sample)))
      .catch((error) => console.error('Could not record metrics:', error))
    runHealthChecks().catch((error) => console.error('Could not run the health checks:', error))
    syncProjectStacks().catch((error) =>
      console.error('Could not check the project stacks:', error)
    )
    syncCopies().catch((error) => console.error('Could not look after the read copies:', error))
    syncSavedSettings().catch((error) =>
      console.error('Could not check the saved settings:', error)
    )
    runFunctionSchedulesIfDue().catch((error) =>
      console.error('Could not run the function schedules:', error)
    )
    failAbandonedCopies().catch((error) => console.error('Could not check the copies:', error))
    failAbandonedBranches().catch((error) => console.error('Could not check the branches:', error))
    syncAllPullRequests().catch((error) =>
      console.error('Could not check the pull requests:', error)
    )
    runMySQLSyncsIfDue().catch((error) =>
      console.error('Could not look after the MySQL connections:', error)
    )
    syncDomains().catch((error) => console.error('Could not check the custom domains:', error))
    runWebhooksIfDue().catch((error) => console.error('Could not send the webhooks:', error))
    syncStripe().catch((error) => console.error('Could not check the Stripe data:', error))
  }, TICK)
  shared.__socketScheduler.unref()

  let gatewayFailed = false
  shared.__socketGatewayTick = setInterval(() => {
    syncGatewayKeys()
      .then(() => {
        gatewayFailed = false
      })
      .catch((error) => {
        // Once per outage, not every 10 seconds
        if (!gatewayFailed) console.error('Could not tell the gateway about API keys:', error)
        gatewayFailed = true
      })
  }, GATEWAY_TICK)
  shared.__socketGatewayTick.unref()
  // Logs are sent on to other tools more often than once a minute
  setInterval(() => {
    runLogDrains().catch((error) => console.error('Could not send logs on:', error))
  }, LOG_DRAIN_TICK).unref()
}

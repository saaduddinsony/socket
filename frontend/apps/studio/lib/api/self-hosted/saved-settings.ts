// Keeps every service running with the settings saved in Studio. Run by the scheduler.
//
// Each step does nothing when the service already has its saved settings, so this is cheap.
// It is what makes a saved setting come back after a restart, a redeploy or a restore.

import { getProjectStack, isProjectStackPaused, ProjectRemovedError } from './metadata'
import { restorePostgrestSettings } from './postgrest-config'
import { listProjectSettings, type ProjectSettingKey } from './project-settings'
import { currentStack, runWithDefaultStack, runWithProjectStack } from './project-stack'
import { restoreRealtimeSettings } from './realtime-config'
import { syncSigningKeys } from './signing'
import { alone } from './signing/turns'
import { serviceConfigAvailable } from './service-config'
import { syncStorageService } from './storage-config'
import { syncStoragePlace } from './storage-place'

async function step(name: string, run: () => Promise<boolean>) {
  try {
    if (await run()) console.log(`Saved settings: ${name} put back`)
  } catch (error) {
    console.error(`Saved settings: could not check ${name}:`, error)
  }
}

/** Runs a step for the default project and for every running project with one of these settings. */
async function forProjectsWith(
  keys: ProjectSettingKey[],
  name: string,
  run: () => Promise<boolean>
) {
  const rows = (await Promise.all(keys.map((key) => listProjectSettings(key)))).flat()
  for (const ref of new Set(rows.map((row) => row.ref))) {
    if (ref === 'default') continue
    await step(`${name} of ${ref}`, async () => {
      const stack = await getProjectStack(ref).catch((error) => {
        // Its settings stay until it is removed for good
        if (error instanceof ProjectRemovedError) return undefined
        throw error
      })
      if (stack?.kind !== 'stack' || isProjectStackPaused(ref)) return false
      return runWithProjectStack(stack, run)
    })
  }
}

/** A change of signing keys writes Storage's settings as well, so the two never run side by side. */
const storageInTurn = () => alone(currentStack().ref, syncStorageService)

export async function syncSavedSettings(): Promise<void> {
  // First: the other settings of Storage and Realtime are applied together with these
  await syncSigningKeys().catch((error) =>
    console.error('Saved settings: could not check the signing keys:', error)
  )

  await step('Data API', () => runWithDefaultStack(restorePostgrestSettings))
  await forProjectsWith(['postgrest'], 'Data API', restorePostgrestSettings)

  await step('Realtime limits', () => runWithDefaultStack(restoreRealtimeSettings))
  await forProjectsWith(['realtime'], 'Realtime limits', restoreRealtimeSettings)

  if (serviceConfigAvailable()) {
    await step('storage settings', () => runWithDefaultStack(storageInTurn))
  }
  await forProjectsWith(
    ['storage', 'storage_s3', 'storage_link_key'],
    'storage settings',
    storageInTurn
  )

  await step('the place of stored files', () => runWithDefaultStack(syncStoragePlace))
  await forProjectsWith(['storage_place'], 'the place of stored files', syncStoragePlace)
}

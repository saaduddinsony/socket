// Keeps every service running with the settings saved in Studio. Run by the scheduler.
//
// Each step does nothing when the service already has its saved settings, so this is cheap.
// It is what makes a saved setting come back after a restart, a redeploy or a restore.

import { getProjectStack, isProjectStackPaused } from './metadata'
import { restorePostgrestSettings, type PostgrestSettings } from './postgrest-config'
import { listProjectSettings } from './project-settings'
import { runWithDefaultStack, runWithProjectStack } from './project-stack'
import { restoreRealtimeSettings } from './realtime-config'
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

export async function syncSavedSettings(): Promise<void> {
  for (const { ref } of await listProjectSettings<PostgrestSettings>('postgrest')) {
    await step(`Data API of ${ref}`, async () => {
      if (ref === 'default') return runWithDefaultStack(restorePostgrestSettings)
      const stack = await getProjectStack(ref)
      if (stack.kind !== 'stack' || isProjectStackPaused(ref)) return false
      return runWithProjectStack(stack, restorePostgrestSettings)
    })
  }
  await step('Realtime limits', () => runWithDefaultStack(restoreRealtimeSettings))
  if (serviceConfigAvailable()) await step('storage settings', syncStorageService)
  await step('the place of stored files', syncStoragePlace)
}

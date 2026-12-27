import {
  dropSafetyCopyIfDue,
  runBackupIfDue,
  runPitrTickIfDue,
} from "./backups";
import {
  prepareReadOnlyAccessOfProjects,
  runProjectBackupsIfDue,
  syncGatewayKeys,
  syncProjectStacks,
} from "./metadata";
import { recordSample } from "./metrics";
import { protectRecordsIfDue } from "./protect-records";
import { loadSignedOutSessions } from "./signed-out-sessions";
import { syncSavedSettings } from "./saved-settings";

const TICK = 60 * 1000;
/** How often the databases are looked at for settings that a read-only login must not see */
const READ_ONLY_EVERY = 5;

// A restarted gateway has forgotten the API keys made in the dashboard until it is told again
const GATEWAY_TICK = 10 * 1000;

const shared = globalThis as unknown as {
  __socketScheduler?: NodeJS.Timeout;
  __socketGatewayTick?: NodeJS.Timeout;
};

/** Background jobs of a self-hosted Studio. Started once, by `instrumentation.ts`. */
export function startScheduler() {
  if (shared.__socketScheduler) return;

  const loadSignedOut = () =>
    loadSignedOutSessions().catch((error) =>
      console.error("Could not read the signed-out sessions:", error),
    );
  // Right away too: a session that was signed out must not work again after a restart
  loadSignedOut();

  const protectRecords = () =>
    protectRecordsIfDue().catch((error) =>
      console.error("Could not seal Socket's own records yet:", error),
    );
  protectRecords();

  let ticks = 0;
  const prepareReadOnly = () => {
    if (ticks++ % READ_ONLY_EVERY !== 0) return;
    prepareReadOnlyAccessOfProjects().catch((error) =>
      console.error(
        "Could not prepare the databases for read-only SQL:",
        error,
      ),
    );
  };
  prepareReadOnly();

  shared.__socketScheduler = setInterval(() => {
    loadSignedOut();
    protectRecords();
    prepareReadOnly();
    // One after the other: a project runs one backup job at a time
    runBackupIfDue()
      .catch((error) => console.error("Scheduled backup failed:", error))
      .then(() => runPitrTickIfDue())
      .catch((error) =>
        console.error("Could not look after the saved changes:", error),
      );
    dropSafetyCopyIfDue().catch((error) =>
      console.error(
        "Could not remove the data kept from before a restore:",
        error,
      ),
    );
    runProjectBackupsIfDue().catch((error) =>
      console.error("Scheduled project backups failed:", error),
    );
    recordSample().catch((error) =>
      console.error("Could not record metrics:", error),
    );
    syncProjectStacks().catch((error) =>
      console.error("Could not check the project stacks:", error),
    );
    syncSavedSettings().catch((error) =>
      console.error("Could not check the saved settings:", error),
    );
  }, TICK);
  shared.__socketScheduler.unref();

  let gatewayFailed = false;
  shared.__socketGatewayTick = setInterval(() => {
    syncGatewayKeys()
      .then(() => {
        gatewayFailed = false;
      })
      .catch((error) => {
        // Once per outage, not every 10 seconds
        if (!gatewayFailed)
          console.error("Could not tell the gateway about API keys:", error);
        gatewayFailed = true;
      });
  }, GATEWAY_TICK);
  shared.__socketGatewayTick.unref();
}

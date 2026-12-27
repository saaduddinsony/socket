import { Layers, Loader2, Table, Webhook } from 'lucide-react'
import { SchemaInstallationStatus } from 'stripe-experiment-sync/supabase'
import { Card, CardContent, cn } from 'ui'

import {
  hasInstallError,
  hasUninstallError,
  isInstallDone,
  isInstalled,
  isInstalling,
  isUninstallDone,
  isUninstalling,
} from './stripe-sync-status'

type StripeSyncChangesCardProps = {
  installationStatus: SchemaInstallationStatus
  className?: string
  isUpgrade?: boolean
}

const ListItemClassName = 'flex items-center gap-x-3 py-2 px-3 border-b'

export const StripeSyncChangesCard = ({
  installationStatus,
  className,
  isUpgrade,
}: StripeSyncChangesCardProps) => {
  const installed = isInstalled(installationStatus)
  const installError = hasInstallError(installationStatus)
  const uninstallError = hasUninstallError(installationStatus)
  const installInProgress = isInstalling(installationStatus)
  const uninstallInProgress = isUninstalling(installationStatus)
  const installDone = isInstallDone(installationStatus)
  const uninstallDone = isUninstallDone(installationStatus)

  // Special case: installed integration with upgrade available (shown in sheet context)
  const isInProgress = installInProgress || uninstallInProgress
  const isInstalledWithUpgrade = installed && isUpgrade

  const title = isInstalledWithUpgrade
    ? 'This integration will upgrade your project:'
    : uninstallDone || installError
      ? 'This integration will modify your project:'
      : isInProgress
        ? 'This integration is modifying your project:'
        : installDone || installed || uninstallError
          ? 'This integration has modified your project:'
          : ''

  const dbLine = isInstalledWithUpgrade
    ? 'Upgrades the database schema named'
    : uninstallDone || installError
      ? 'Creates a new database schema named'
      : installInProgress
        ? isUpgrade
          ? 'Upgrading database schema named'
          : 'Creating a new database schema named'
        : installDone || installed || uninstallError
          ? 'Created a new database schema named'
          : uninstallInProgress
            ? 'Dropping database schema named'
            : ''

  const tableAndViewLine = isInstalledWithUpgrade
    ? 'Upgrades tables and views in the'
    : uninstallDone || installError
      ? 'Creates tables and views in the'
      : installInProgress
        ? isUpgrade
          ? 'Upgrading tables and views in the'
          : 'Creating tables and views in the'
        : installDone || installed || uninstallError
          ? 'Created tables and views in the'
          : uninstallInProgress
            ? 'Dropping tables and views in the'
            : ''

  const webhookLine = isInstalledWithUpgrade
    ? 'Uses the same webhook in your Stripe account'
    : uninstallDone || installError
      ? 'Adds a webhook to your Stripe account, so changes arrive at once'
      : installInProgress
        ? isUpgrade
          ? 'Checking the webhook in your Stripe account'
          : 'Adding a webhook to your Stripe account, so changes arrive at once'
        : installDone || installed || uninstallError
          ? 'Added a webhook to your Stripe account, so changes arrive at once'
          : uninstallInProgress
            ? 'Removing the webhook from your Stripe account'
            : ''

  const scheduleLine = isInstalledWithUpgrade
    ? 'Copies everything again'
    : uninstallDone || installError
      ? 'Copies all your Stripe data, and checks all of it again every day'
      : installInProgress
        ? isUpgrade
          ? 'Copying everything again'
          : 'Preparing to copy all your Stripe data'
        : installDone || installed || uninstallError
          ? 'Copies all your Stripe data, and checks all of it again every day'
          : uninstallInProgress
            ? 'Stopping the daily check'
            : ''

  return (
    <div className="flex flex-col gap-y-4">
      <h4>{title}</h4>
      <Card className={cn(className)}>
        <CardContent className="p-0">
          <ul className="text-foreground-light text-sm">
            <li className={ListItemClassName}>
              {isInProgress ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Table size={16} strokeWidth={1.5} className="text-foreground-lighter shrink-0" />
              )}
              <span>
                {dbLine} <code className="text-code-inline">stripe</code>
              </span>
            </li>
            <li className={ListItemClassName}>
              {isInProgress ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Table size={16} strokeWidth={1.5} className="text-foreground-lighter shrink-0" />
              )}
              <span>
                {tableAndViewLine} <code className="text-code-inline">stripe</code> schema for
                synced Stripe data
              </span>
            </li>
            <li className={ListItemClassName}>
              {isInProgress ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Webhook size={16} strokeWidth={1.5} className="text-foreground-lighter shrink-0" />
              )}
              <span>{webhookLine}</span>
            </li>
            <li className="flex items-center gap-x-3 py-2 px-3">
              {isInProgress ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Layers size={16} strokeWidth={1.5} className="text-foreground-lighter shrink-0" />
              )}
              <span>{scheduleLine}</span>
            </li>
          </ul>
        </CardContent>
      </Card>
    </div>
  )
}

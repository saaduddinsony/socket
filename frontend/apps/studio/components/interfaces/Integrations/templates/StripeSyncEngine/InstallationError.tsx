import { useParams } from 'common'
import { Button } from 'ui'

import { useStripeSyncStatus } from './useStripeSyncStatus'
import AlertError from '@/components/ui/AlertError'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'

export const InstallationError = ({
  error,
  handleUninstall,
  handleOpenInstallSheet,
  isUpgrade,
  installing,
  uninstalling,
}: {
  error: 'install' | 'uninstall'
  handleUninstall: () => void
  handleOpenInstallSheet: () => void
  isUpgrade?: boolean
  installing?: boolean
  uninstalling?: boolean
}) => {
  const {
    schemaComment: { errorMessage },
  } = useStripeSyncStatus()

  if (error === 'uninstall') {
    return (
      <AlertError
        layout="horizontal"
        subject="Failed to uninstall Stripe Sync Engine"
        error={errorMessage ? { message: errorMessage } : undefined}
        description="Nothing is copied from Stripe any more. Try again to remove what is left."
        additionalActions={
          <Button
            type="default"
            onClick={handleUninstall}
            disabled={uninstalling}
            loading={uninstalling}
          >
            Retry uninstallation
          </Button>
        }
      />
    )
  }

  if (error === 'install') {
    return (
      <AlertError
        subject={
          isUpgrade
            ? 'Failed to upgrade Stripe Sync Engine'
            : 'Failed to install Stripe Sync Engine'
        }
        error={errorMessage ? { message: errorMessage } : undefined}
        description={
          isUpgrade
            ? 'The data that was there is still there. Try again.'
            : 'Enter the key again to start over. What was made so far is used again.'
        }
        additionalActions={
          <Button
            type="default"
            onClick={handleOpenInstallSheet}
            disabled={installing}
            loading={installing}
          >
            {isUpgrade ? 'Retry upgrade' : 'Retry installation'}
          </Button>
        }
      />
    )
  }

  return null
}

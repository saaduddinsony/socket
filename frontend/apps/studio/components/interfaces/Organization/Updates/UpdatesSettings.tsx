import { Check, Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, CardFooter, Checkbox_Shadcn_ } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import {
  PageSection,
  PageSectionContent,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { describeFailure, progressSteps } from './Updates.utils'
import { Markdown } from '@/components/interfaces/Markdown'
import {
  useCheckForUpdatesMutation,
  useInstallUpdateMutation,
  useUpdateStatusQuery,
} from '@/data/updates/updates-query'
import { IS_PHP_EDITION } from '@/lib/edition'

const formatDate = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''

export const UpdatesSettings = () => {
  const { data: status, error, isPending } = useUpdateStatusQuery({ watch: true })
  const { mutate: check, isPending: isChecking } = useCheckForUpdatesMutation()
  const { mutate: install, isPending: isStarting } = useInstallUpdateMutation()

  const [backup, setBackup] = useState(true)
  const [confirming, setConfirming] = useState(false)

  // Studio is one of the services an update restarts. While it is away the requests of this
  // page fail, which is expected, so remember that an update was running.
  const sawRunning = useRef(false)
  const job = status?.job
  const isRunning = job?.state === 'running'
  if (isRunning) sawRunning.current = true
  const isReconnecting = !!error && sawRunning.current

  useEffect(() => {
    // The page still runs the code of the version before. Load the new one.
    if (job?.state === 'done' && sawRunning.current) {
      sawRunning.current = false
      window.location.reload()
    }
  }, [job?.state])

  if (isPending) return <GenericSkeletonLoader />

  if (!status) {
    return (
      <Admonition
        type="warning"
        title="The update status could not be read"
        description={error?.message ?? 'Reload the page to try again.'}
      />
    )
  }

  const { latest, currentVersion, updateAvailable } = status
  const busy = isRunning || isReconnecting
  const steps = progressSteps(job, isReconnecting)
  const justUpdated =
    job?.state === 'done' && !!job.version && job.version === currentVersion && !updateAvailable

  const onCheck = () =>
    check(undefined, {
      onSuccess: (result) => {
        if (result.checkError) toast.error(result.checkError)
        else if (result.updateAvailable) toast.success(`Version ${result.latest?.version} is available`)
        else toast.success('Socket is up to date')
      },
      onError: (cause) => toast.error(cause.message),
    })

  const onInstall = () => {
    if (!latest) return
    install(
      { version: latest.version, backup },
      {
        onSuccess: () => setConfirming(false),
        onError: (cause) => {
          setConfirming(false)
          toast.error(cause.message)
        },
      }
    )
  }

  return (
    <>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Version</PageSectionTitle>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-col gap-1">
                <p className="text-sm text-foreground-light">Installed</p>
                <p className="text-xl text-foreground">
                  {currentVersion ?? 'A build without a version number'}
                </p>
              </div>
              <div className="flex flex-col gap-1 sm:items-end">
                {!status.checkEnabled ? (
                  <Badge>Update check is off</Badge>
                ) : updateAvailable ? (
                  <Badge variant="success">Version {latest?.version} is available</Badge>
                ) : latest ? (
                  <Badge>Up to date</Badge>
                ) : (
                  <Badge>No release found yet</Badge>
                )}
                {status.checkedAt && (
                  <p className="text-xs text-foreground-lighter">
                    Checked {formatDate(status.checkedAt)}
                  </p>
                )}
              </div>
            </CardContent>
            {status.checkError && (
              <CardContent>
                <Admonition
                  type="warning"
                  title="The last check did not work"
                  description={status.checkError}
                />
              </CardContent>
            )}
            {!status.checkEnabled && (
              <CardContent>
                <p className="text-sm text-foreground-light">
                  This server is set not to look for new releases (
                  <code className="text-code-inline">SOCKET_UPDATE_CHECK=false</code>).
                </p>
              </CardContent>
            )}
            <CardFooter className="justify-end">
              <Button
                type="default"
                icon={<RefreshCw />}
                loading={isChecking}
                disabled={busy || !status.checkEnabled}
                onClick={onCheck}
              >
                Check for updates
              </Button>
            </CardFooter>
          </Card>
        </PageSectionContent>
      </PageSection>

      {(busy || job?.state === 'failed' || justUpdated) && (
        <PageSection>
          <PageSectionMeta>
            <PageSectionSummary>
              <PageSectionTitle>
                {busy
                  ? `Updating to ${job?.version ?? 'the new version'}`
                  : justUpdated
                    ? 'Last update'
                    : 'Last update did not finish'}
              </PageSectionTitle>
            </PageSectionSummary>
          </PageSectionMeta>
          <PageSectionContent>
            {busy && (
              <Card>
                <CardContent>
                  <ul className="flex flex-col gap-2" aria-live="polite">
                    {steps.map(({ label, done }) => (
                      <li key={label} className="flex items-center gap-2 text-sm">
                        {done ? (
                          <Check size={14} className="text-brand-600" />
                        ) : (
                          <Loader2 size={14} className="animate-spin text-foreground-light" />
                        )}
                        <span className={done ? 'text-foreground-light' : 'text-foreground'}>
                          {label}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
                <CardContent>
                  <p className="text-sm text-foreground-light">
                    {IS_PHP_EDITION
                      ? 'Keep this page open. Socket works as before until the new version is ready. Then requests wait for some seconds, and this page comes back by itself.'
                      : 'Keep this page open. The dashboard and the API are away for a minute or two while the services restart, and this page comes back by itself.'}
                  </p>
                </CardContent>
              </Card>
            )}
            {!busy && justUpdated && (
              <Admonition
                type="default"
                title={`Updated to version ${job?.version}`}
                description={
                  [job?.finishedAt ? `Finished ${formatDate(job.finishedAt)}.` : '', job?.note ?? '']
                    .filter(Boolean)
                    .join(' ') || undefined
                }
              />
            )}
            {!busy && job?.state === 'failed' && (
              <Admonition
                type={job.rolledBack === false ? 'destructive' : 'warning'}
                title={describeFailure(job, currentVersion)}
                description={job.error ?? undefined}
              />
            )}
          </PageSectionContent>
        </PageSection>
      )}

      {updateAvailable && latest && !busy && (
        <PageSection>
          <PageSectionMeta>
            <PageSectionSummary>
              <PageSectionTitle>Version {latest.version}</PageSectionTitle>
            </PageSectionSummary>
          </PageSectionMeta>
          <PageSectionContent>
            <Card>
              <CardContent className="flex flex-col gap-3">
                {latest.publishedAt && (
                  <p className="text-xs text-foreground-lighter">
                    Released {formatDate(latest.publishedAt)}
                  </p>
                )}
                {latest.notes ? (
                  <Markdown extLinks className="max-h-80 overflow-y-auto text-foreground-light">
                    {latest.notes}
                  </Markdown>
                ) : (
                  <p className="text-sm text-foreground-light">
                    This release has no notes.
                  </p>
                )}
                {latest.url && (
                  <a
                    href={latest.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm text-foreground underline"
                  >
                    Read the full release notes
                  </a>
                )}
              </CardContent>
              {status.canInstall && IS_PHP_EDITION ? (
                <CardContent>
                  <p className="text-sm">
                    <span className="text-foreground">Every project is backed up first</span>
                    <span className="block text-foreground-light">
                      Kept with your other backups under Database, Backups. If a backup fails, the
                      update does not start.
                    </span>
                  </p>
                </CardContent>
              ) : status.canInstall ? (
                <CardContent>
                  <label className="flex items-start gap-3 text-sm">
                    <Checkbox_Shadcn_
                      checked={backup}
                      onCheckedChange={(value) => setBackup(value === true)}
                      className="mt-0.5"
                    />
                    <span>
                      <span className="text-foreground">Back up the database first</span>
                      <span className="block text-foreground-light">
                        Kept with your other backups under Database, Backups. If the backup
                        fails, the update does not start.
                      </span>
                    </span>
                  </label>
                </CardContent>
              ) : (
                <CardContent>
                  <Admonition
                    type="warning"
                    title="This server cannot install it with the button"
                    description={status.cannotInstallReason ?? undefined}
                  />
                </CardContent>
              )}
              <CardFooter className="justify-end">
                <Button
                  type="primary"
                  disabled={!status.canInstall}
                  onClick={() => setConfirming(true)}
                >
                  Update to {latest.version}
                </Button>
              </CardFooter>
            </Card>
          </PageSectionContent>
        </PageSection>
      )}

      <ConfirmationModal
        visible={confirming}
        loading={isStarting}
        title={`Update Socket to ${latest?.version ?? ''}?`}
        confirmLabel="Update now"
        confirmLabelLoading="Starting"
        variant={backup ? 'default' : 'warning'}
        onCancel={() => setConfirming(false)}
        onConfirm={onInstall}
        alert={
          backup
            ? undefined
            : {
                title: 'No backup will be made',
                description:
                  'Database changes of a release cannot be undone without one. Go back and tick the box unless you have a backup of your own.',
              }
        }
      >
        <p className="text-sm text-foreground-light">
          {IS_PHP_EDITION
            ? 'Socket makes a backup, downloads the new version and checks it while everything goes on. At the end, requests wait for some seconds. Your database, files, settings and keys stay where they are. If the new version does not start, Socket goes back to the one you have now.'
            : "Every service restarts, so the dashboard and your apps' API are away for a minute or two. Your database, files and settings stay where they are. If the new version does not start, Socket goes back to the one you have now."}
        </p>
      </ConfirmationModal>
    </>
  )
}

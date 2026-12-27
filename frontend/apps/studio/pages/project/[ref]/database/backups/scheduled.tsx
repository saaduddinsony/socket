import { useParams } from 'common'
import dayjs from 'dayjs'
import { Database, Download, Loader2, MoreVertical, RotateCcw, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  copyToClipboard,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { BackupProgress } from '@/components/interfaces/Database/Backups/SelfHosted/BackupProgress'
import {
  kindLabel,
  showJob,
  whatIsInside,
} from '@/components/interfaces/Database/Backups/SelfHosted/Backups.utils'
import { OffsiteStorage } from '@/components/interfaces/Database/Backups/SelfHosted/OffsiteStorage'
import { PointInTime } from '@/components/interfaces/Database/Backups/SelfHosted/PointInTime'
import {
  RestoreHereDialog,
  RestoreToNewProjectDialog,
} from '@/components/interfaces/Database/Backups/SelfHosted/RestoreDialogs'
import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import {
  fetchOtherServerKeys,
  getBackupsUrl,
  useCreateBackupMutation,
  useDeleteBackupMutation,
  useDropSafetyCopyMutation,
  useSelfHostedBackupsQuery,
  useUndoRestoreMutation,
  type OtherServerKeys,
} from '@/data/database/self-hosted-backups-query'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import type { BackupFile } from '@/lib/api/self-hosted/backups'
import { IS_PHP_EDITION } from '@/lib/edition'
import type { NextPageWithLayout } from '@/types'

const formatTime = (value: string) => dayjs(value).format('D MMM YYYY, HH:mm')

const KeptBadges = ({ backup }: { backup: BackupFile }) => (
  <div className="flex flex-wrap gap-1">
    {backup.local && <Badge>On this server</Badge>}
    {backup.offsite && <Badge variant="success">Off-server</Badge>}
    {backup.offsiteError && (
      <Badge variant="destructive" title={backup.offsiteError}>
        Off-server copy failed
      </Badge>
    )}
  </div>
)

const BackupsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data, error, isPending } = useSelfHostedBackupsQuery(ref)
  const { mutate: createBackup, isPending: isStarting } = useCreateBackupMutation(ref)
  const { mutate: deleteBackup, isPending: isDeleting } = useDeleteBackupMutation(ref)
  const { mutate: undoRestore, isPending: isUndoing } = useUndoRestoreMutation(ref)
  const { mutate: dropCopy, isPending: isDropping } = useDropSafetyCopyMutation(ref)

  const [restoreHere, setRestoreHere] = useState<BackupFile | null>(null)
  const [restoreNew, setRestoreNew] = useState<BackupFile | null>(null)
  const [momentHere, setMomentHere] = useState<string | null>(null)
  const [momentNew, setMomentNew] = useState<string | null>(null)
  const [toDelete, setToDelete] = useState<BackupFile | null>(null)
  const [confirmUndo, setConfirmUndo] = useState(false)
  const [confirmDrop, setConfirmDrop] = useState(false)
  const [otherKeys, setOtherKeys] = useState<OtherServerKeys | null>(null)

  // A restore restarts the database, and for the default project that is the database this
  // page's requests rely on. While it is away a failed request is expected.
  const sawRestore = useRef(false)
  const restoreRunning = !!data?.running && data.job?.type !== 'backup'
  useEffect(() => {
    if (restoreRunning) sawRestore.current = true
    else if (data && !error) sawRestore.current = false
  }, [restoreRunning, data, error])
  const isReconnecting = !!error && sawRestore.current

  const isRunning = isStarting || !!data?.running

  // Self-hosted: a project with a stack of its own has a database, and backups, of its own
  const { data: project } = useSelectedProjectQuery()
  const { data: organization } = useSelectedOrganizationQuery()
  const hasOwnStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'
  const projectName = project?.name ?? ref ?? ''

  const restore = data?.restore
  const job = data?.job ?? null

  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth className="flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="heading-title m-0">Backups</h1>
            <p className="text-sm text-foreground-light mt-1 m-0">
              {hasOwnStack || IS_PHP_EDITION
                ? 'Copies of this project: its database with tables, users and sign-in settings, and its uploaded files. Other projects are backed up on their own pages.'
                : 'Copies of the default project: its database with tables, users, sign-in settings and Socket\u2019s own tables, and its uploaded files. A project with a stack of its own is backed up on its own Backups page.'}
            </p>
          </div>
          <Button
            type="primary"
            disabled={!data?.enabled || isRunning}
            icon={isRunning ? <Loader2 className="animate-spin" /> : <Database />}
            onClick={() =>
              createBackup(undefined, {
                onError: (error) => toast.error(`Could not start a backup: ${error.message}`),
              })
            }
          >
            {isRunning ? 'Working' : 'Back up now'}
          </Button>
        </div>

        {isPending && <GenericSkeletonLoader />}
        {isReconnecting && (
          <Admonition
            type="default"
            title="The database is restarting"
            description="This is the last step of the restore. The page continues by itself in about a minute."
          />
        )}
        {error && !isReconnecting && (
          <Admonition type="warning" title="Could not load backups" description={error.message} />
        )}

        {data && !data.enabled && (
          <Admonition
            type="warning"
            title="Backups are not set up on this server"
            description="Update docker-compose.yml to the current version, which adds a volume for backups and the provisioner service, then run docker compose up -d."
          />
        )}

        {data?.enabled && (
          <>
            {showJob(job, new Date()) && job && <BackupProgress job={job} />}

            {data.newProject && (
              <Admonition
                type={data.newProject.state === 'failed' ? 'destructive' : 'default'}
                title={
                  data.newProject.state === 'creating'
                    ? `Creating the project \u201c${data.newProject.name}\u201d`
                    : data.newProject.state === 'restoring'
                      ? `Restoring into \u201c${data.newProject.name}\u201d`
                      : data.newProject.state === 'done'
                        ? `\u201c${data.newProject.name}\u201d is ready`
                        : `The restore into \u201c${data.newProject.name}\u201d failed`
                }
                description={
                  data.newProject.state === 'failed' ? (
                    data.newProject.error
                  ) : data.newProject.ref ? (
                    <Link
                      className="underline underline-offset-4"
                      href={`/project/${data.newProject.ref}/database/backups/scheduled`}
                    >
                      {data.newProject.state === 'done'
                        ? 'Open the new project'
                        : 'Follow the restore in the new project'}
                    </Link>
                  ) : (
                    'A new project takes a minute or two to start. The restore follows by itself.'
                  )
                }
              />
            )}

            {data.lastError && job?.state !== 'failed' && (
              <Admonition
                type="destructive"
                title={`The backup of ${formatTime(data.lastError.at)} did not finish`}
                description={data.lastError.message}
              />
            )}

            {restore?.state === 'restored' && (
              <Admonition
                type="default"
                title={`This project was restored to the backup of ${formatTime(
                  (
                    data.backups.find((backup) => backup.name === restore.backup) ?? {
                      createdAt: restore.at,
                    }
                  ).createdAt
                )}`}
                description={
                  <div className="flex flex-col gap-3">
                    <p className="m-0">
                      {restore.canUndo
                        ? `Restored on ${formatTime(restore.at)}. The data from before the restore is kept until ${formatTime(restore.undoUntil)}, then it is removed.`
                        : `Restored on ${formatTime(restore.at)}.`}
                    </p>
                    {restore.otherServer?.keysDiffer && (
                      <div className="flex flex-col gap-2">
                        <p className="m-0">
                          This backup comes from another server, whose API keys differ from this
                          server&apos;s. Users and passwords were restored and work with this
                          server&apos;s keys. Apps that still carry the old keys need either this
                          server&apos;s keys, or the old values put into this server&apos;s
                          environment (JWT_SECRET, ANON_KEY, SERVICE_ROLE_KEY) and a redeploy.
                        </p>
                        {otherKeys ? (
                          <pre className="m-0 overflow-x-auto rounded-md border bg-surface-100 p-3 font-mono text-xs text-foreground">
                            {`JWT_SECRET=${otherKeys.jwtSecret}\nANON_KEY=${otherKeys.anonKey}\nSERVICE_ROLE_KEY=${otherKeys.serviceKey}`}
                          </pre>
                        ) : null}
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="default"
                            onClick={() =>
                              otherKeys
                                ? copyToClipboard(
                                    `JWT_SECRET=${otherKeys.jwtSecret}\nANON_KEY=${otherKeys.anonKey}\nSERVICE_ROLE_KEY=${otherKeys.serviceKey}`,
                                    () => toast.success('Copied')
                                  )
                                : fetchOtherServerKeys(ref!).then(setOtherKeys, (error) =>
                                    toast.error(error.message)
                                  )
                            }
                          >
                            {otherKeys ? 'Copy' : 'Show the old server\u2019s keys'}
                          </Button>
                        </div>
                      </div>
                    )}
                    {restore.canUndo && (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="default"
                          icon={<RotateCcw />}
                          disabled={isRunning}
                          onClick={() => setConfirmUndo(true)}
                        >
                          Undo restore
                        </Button>
                        <Button
                          type="default"
                          disabled={isRunning}
                          onClick={() => setConfirmDrop(true)}
                        >
                          Remove the kept data now
                        </Button>
                      </div>
                    )}
                  </div>
                }
              />
            )}

            <p className="text-sm text-foreground-light m-0">
              {data.intervalHours === 0
                ? 'Scheduled backups are turned off with SOCKET_BACKUP_INTERVAL_HOURS=0.'
                : `Socket makes a backup every ${data.intervalHours} hours and keeps it for ${data.retentionDays} days.`}{' '}
              Backups you make yourself stay until you delete them. Uploaded files in a backup take
              no extra space on this server.
            </p>

            <Card className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Created</TableHead>
                    <TableHead className="hidden md:table-cell">Type</TableHead>
                    <TableHead className="hidden md:table-cell">Contains</TableHead>
                    <TableHead className="hidden md:table-cell">Kept</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.backups.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={5} className="text-center text-foreground-lighter">
                        No backups yet
                      </TableCell>
                    </TableRow>
                  )}
                  {data.backups.map((backup) => (
                    <TableRow key={backup.name}>
                      <TableCell title={backup.name}>
                        <span className="whitespace-nowrap">{formatTime(backup.createdAt)}</span>
                        {/* On a phone the other columns move under the date */}
                        <div className="mt-1 flex flex-col gap-1 text-xs text-foreground-light md:hidden">
                          <span>
                            {kindLabel(backup.kind)} · {whatIsInside(backup)}
                          </span>
                          <KeptBadges backup={backup} />
                        </div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell">
                        <Badge>{kindLabel(backup.kind)}</Badge>
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap md:table-cell">
                        {whatIsInside(backup)}
                      </TableCell>
                      <TableCell className="hidden md:table-cell">
                        <KeptBadges backup={backup} />
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-2">
                          <Button
                            type="default"
                            icon={<RotateCcw />}
                            disabled={isRunning}
                            onClick={() =>
                              data.onJoinedServer ? setRestoreNew(backup) : setRestoreHere(backup)
                            }
                          >
                            <span className="sr-only md:not-sr-only">Restore</span>
                          </Button>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="default"
                                className="px-1.5"
                                icon={<MoreVertical />}
                                aria-label={`More actions for the backup of ${formatTime(backup.createdAt)}`}
                              />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-56">
                              <DropdownMenuItem
                                disabled={isRunning}
                                onClick={() => setRestoreNew(backup)}
                              >
                                Restore into a new project
                              </DropdownMenuItem>
                              {backup.local && (
                                <DropdownMenuItem asChild>
                                  <a href={`${getBackupsUrl(ref!)}/${backup.name}`} download>
                                    <Download className="mr-2 h-4 w-4" />
                                    {IS_PHP_EDITION ? 'Download as a zip' : 'Download the database'}
                                  </a>
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                disabled={isRunning}
                                onClick={() => setToDelete(backup)}
                              >
                                <Trash2 className="mr-2 h-4 w-4" />
                                Delete
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>

            {IS_PHP_EDITION ? null : data.onJoinedServer ? (
              <Admonition
                type="default"
                title="This project runs on a joined server"
                description="Its backups are made and kept on the main server, with its uploaded files, so they outlive the joined server. Restore brings one back as a new project on the main server. Restoring in place and going back to any minute work for projects on the main server only."
              />
            ) : (
              <PointInTime
                projectRef={ref!}
                pitr={data.pitr}
                isBusy={isRunning}
                onRestoreHere={setMomentHere}
                onRestoreNew={setMomentNew}
              />
            )}

            {!IS_PHP_EDITION && <OffsiteStorage projectRef={ref!} offsite={data.offsite} />}

            {!data.onJoinedServer && !IS_PHP_EDITION && (
              <div className="text-sm text-foreground-light">
                <h2 className="text-base text-foreground">When the dashboard is not reachable</h2>
                <p className="mt-1">
                  A backup on this server can also be restored from the server&apos;s command line. In
                  the folder with docker-compose.yml, run:
                </p>
                <pre className="mt-2 rounded-md border bg-surface-100 p-3 font-mono text-xs overflow-x-auto">
                  ./restore-backup.sh {hasOwnStack ? `--project ${ref} ` : ''}
                  {data.backups.find((backup) => backup.local)?.name ?? '<backup name>'}
                </pre>
              </div>
            )}
          </>
        )}
      </ScaffoldSection>

      <RestoreHereDialog
        projectRef={ref!}
        projectName={projectName}
        backup={restoreHere}
        moment={momentHere}
        undoDays={data?.undoDays ?? 3}
        isDefaultProject={!hasOwnStack && !IS_PHP_EDITION}
        hasSafetyCopy={!!restore?.canUndo}
        onClose={() => {
          setRestoreHere(null)
          setMomentHere(null)
        }}
      />
      <RestoreToNewProjectDialog
        projectRef={ref!}
        projectName={projectName}
        backup={restoreNew}
        moment={momentNew}
        organizationSlug={organization?.slug}
        onClose={() => {
          setRestoreNew(null)
          setMomentNew(null)
        }}
      />
      <ConfirmationModal
        visible={!!toDelete}
        variant="destructive"
        title="Delete this backup?"
        confirmLabel="Delete backup"
        loading={isDeleting}
        onCancel={() => setToDelete(null)}
        onConfirm={() =>
          toDelete &&
          deleteBackup(
            { name: toDelete.name },
            {
              onSuccess: () => setToDelete(null),
              onError: (error) => toast.error(`Could not delete the backup: ${error.message}`),
            }
          )
        }
      >
        <p className="text-sm text-foreground-light">
          The backup of {toDelete ? formatTime(toDelete.createdAt) : ''} is removed from this server
          {toDelete?.offsite ? ' and from the off-server storage' : ''}. This cannot be undone.
        </p>
      </ConfirmationModal>
      <ConfirmationModal
        visible={confirmUndo}
        title="Undo the restore?"
        confirmLabel="Undo restore"
        loading={isUndoing}
        onCancel={() => setConfirmUndo(false)}
        onConfirm={() =>
          undoRestore(undefined, {
            onSuccess: () => setConfirmUndo(false),
            onError: (error) => toast.error(`Could not undo the restore: ${error.message}`),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          The project goes back to the data it had right before the restore. What was written since
          the restore is replaced. The backup itself stays, so it can be restored again.
        </p>
      </ConfirmationModal>
      <ConfirmationModal
        visible={confirmDrop}
        variant="destructive"
        title="Remove the data from before the restore?"
        confirmLabel="Remove it"
        loading={isDropping}
        onCancel={() => setConfirmDrop(false)}
        onConfirm={() =>
          dropCopy(undefined, {
            onSuccess: () => setConfirmDrop(false),
            onError: (error) => toast.error(error.message),
          })
        }
      >
        <p className="text-sm text-foreground-light">
          This frees the disk space it takes. After that the restore can no longer be undone.
        </p>
      </ConfirmationModal>
    </ScaffoldContainer>
  )
}

BackupsPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Backups">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default BackupsPage

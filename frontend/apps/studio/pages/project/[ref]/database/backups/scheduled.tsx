import { useParams } from 'common'
import dayjs from 'dayjs'
import { Database, Download, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'

import DatabaseLayout from '@/components/layouts/DatabaseLayout/DatabaseLayout'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import { ScaffoldContainer, ScaffoldSection } from '@/components/layouts/Scaffold'
import {
  getBackupsUrl,
  useCreateBackupMutation,
  useSelfHostedBackupsQuery,
} from '@/data/database/self-hosted-backups-query'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { formatBytes } from '@/lib/helpers'
import type { NextPageWithLayout } from '@/types'

const BackupsPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data, error, isPending } = useSelfHostedBackupsQuery(ref)
  const { mutate: createBackup, isPending: isStarting } = useCreateBackupMutation(ref)

  const isRunning = isStarting || !!data?.running

  // Self-hosted: a project with a stack of its own has a database, and backups, of its own
  const { data: project } = useSelectedProjectQuery()
  const hasOwnStack = (project as { stack_kind?: string } | undefined)?.stack_kind === 'stack'

  return (
    <ScaffoldContainer size="large" className="pb-24">
      <ScaffoldSection isFullWidth className="flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="text-2xl m-0">Backups</h1>
            <p className="text-sm text-foreground-light mt-1 m-0">
              {hasOwnStack
                ? 'Copies of this project\u2019s own database, with its tables, users and settings. Other projects are backed up on their own pages. Uploaded storage files are not included.'
                : 'Copies of the default database, with the tables, users and settings of the default project and of projects that share its database. A project with a stack of its own is backed up on its own Backups page. Uploaded storage files are not included.'}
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
            {isRunning ? 'Backing up' : 'Back up now'}
          </Button>
        </div>

        {isPending && <GenericSkeletonLoader />}
        {error && (
          <Admonition type="warning" title="Could not load backups" description={error.message} />
        )}

        {data && !data.enabled && (
          <Admonition
            type="warning"
            title="Backups are not set up on this server"
            description="Update docker-compose.yml to the current version, which adds a volume for backups, then run docker compose up -d."
          />
        )}

        {data?.enabled && (
          <>
            {data.lastError && (
              <Admonition
                type="destructive"
                title={`The backup of ${dayjs(data.lastError.at).format('D MMM YYYY, HH:mm')} failed`}
                description={data.lastError.message}
              />
            )}

            <p className="text-sm text-foreground-light m-0">
              {data.intervalHours === 0
                ? 'Scheduled backups are turned off with SOCKET_BACKUP_INTERVAL_HOURS=0.'
                : `Socket makes a backup every ${data.intervalHours} hours and keeps it for ${data.retentionDays} days.`}{' '}
              Backups you make yourself are never deleted automatically.
            </p>

            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Created</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.backups.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={4} className="text-center text-foreground-lighter">
                        No backups yet
                      </TableCell>
                    </TableRow>
                  )}
                  {data.backups.map((backup) => (
                    <TableRow key={backup.name}>
                      <TableCell title={backup.name}>
                        {dayjs(backup.createdAt).format('D MMM YYYY, HH:mm')}
                      </TableCell>
                      <TableCell>
                        <Badge>{backup.kind === 'scheduled' ? 'Scheduled' : 'Manual'}</Badge>
                      </TableCell>
                      <TableCell>{formatBytes(backup.sizeBytes)}</TableCell>
                      <TableCell className="text-right">
                        <Button asChild type="default" icon={<Download />}>
                          <a href={`${getBackupsUrl(ref!)}/${backup.name}`} download>
                            Download
                          </a>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>

            <Admonition
              type="default"
              title="Keep a copy somewhere else"
              description="These backups are on the same server as the database. Download one regularly, so that losing the server does not lose both."
            />

            <div className="text-sm text-foreground-light">
              <h2 className="text-base text-foreground">Restore a backup</h2>
              <p className="mt-1">
                {hasOwnStack
                  ? 'Restoring replaces this project\u2019s database and takes this project offline while it runs, so it is done on the server. Other projects keep running. The current database is kept next to the restored one. In the folder with docker-compose.yml, run:'
                  : 'Restoring replaces the whole database and takes Socket offline while it runs, so it is done on the server. The current database is kept next to the restored one. In the folder with docker-compose.yml, run:'}
              </p>
              <pre className="mt-2 rounded-md border bg-surface-100 p-3 font-mono text-xs overflow-x-auto">
                ./restore-backup.sh {hasOwnStack ? `--project ${ref} ` : ''}
                {data.backups[0]?.name ?? '<backup name>'}
              </pre>
            </div>
          </>
        )}
      </ScaffoldSection>
    </ScaffoldContainer>
  )
}

BackupsPage.getLayout = (page) => (
  <DefaultLayout>
    <DatabaseLayout title="Backups">{page}</DatabaseLayout>
  </DefaultLayout>
)

export default BackupsPage

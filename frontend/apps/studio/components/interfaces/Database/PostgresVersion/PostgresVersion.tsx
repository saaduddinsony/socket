import dayjs from 'dayjs'
import Link from 'next/link'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent } from 'ui'
import { Admonition, GenericSkeletonLoader } from 'ui-patterns'

import { BackupProgress } from '../Backups/SelfHosted/BackupProgress'
import { showJob } from '../Backups/SelfHosted/Backups.utils'
import { ConfirmPostgresDialog } from './ConfirmPostgresDialog'
import { checkFacts, comparedText, lostByGoingBack, viewOf } from './PostgresVersion.utils'
import {
  type PostgresAction,
  usePostgresActionMutation,
  usePostgresCheckMutation,
  usePostgresVersionQuery,
} from '@/data/database/self-hosted-postgres-version-query'

const when = (time?: string) => (time ? dayjs(time).format('D MMM YYYY, HH:mm') : '')

const Points = ({ items }: { items: string[] }) => (
  <ul className="m-0 flex max-w-2xl list-disc flex-col gap-1.5 pl-5 text-sm text-foreground-light">
    {items.map((item) => (
      <li key={item}>{item}</li>
    ))}
  </ul>
)

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <Card>
    <CardContent className="flex flex-col gap-4 p-6">
      <h2 className="m-0 text-base text-foreground">{title}</h2>
      {children}
    </CardContent>
  </Card>
)

/** Which Postgres the project runs, moving it to the newest one, and the way back. */
export const PostgresVersion = ({
  projectRef,
  projectName,
}: {
  projectRef?: string
  projectName: string
}) => {
  const { data, error, isPending } = usePostgresVersionQuery(projectRef)
  const { mutate: check, isPending: isChecking } = usePostgresCheckMutation(projectRef)
  const { mutate: act, isPending: isActing } = usePostgresActionMutation(projectRef)
  const [asking, setAsking] = useState<PostgresAction | null>(null)

  const busy = !!data?.busy
  const view = data ? viewOf(data) : 'unknown'
  const move = data?.move ?? null
  const moving = data?.job?.state === 'running'

  const dialog = data && {
    move: {
      title: `Move to Postgres ${data.newest}`,
      description: 'Everything in this project is copied into a new database, and compared.',
      action: `Move to Postgres ${data.newest}`,
      danger: false,
      points: [
        ...(data.check?.ok ? checkFacts(data.check) : []),
        'A backup is made first.',
        'If anything goes wrong on the way, the project goes on with the database it has now.',
        `The old database is kept afterwards until you remove it, so you can go back to Postgres ${data.major}.`,
        ...(!!data?.isDefault
          ? ['The dashboard uses this database too. For a moment it cannot save changes either.']
          : []),
      ],
    },
    undo: {
      title: `Go back to Postgres ${move?.from ?? ''}`,
      description: `The project continues with its database as it was on ${when(move?.movedAt)}.`,
      action: `Go back to Postgres ${move?.from ?? ''}`,
      danger: true,
      points: [
        ...(move ? lostByGoingBack(move, !!data?.isDefault, when(move.movedAt)) : []),
        'A backup of the data as it is now is made first. You can download it, or restore it into a new project to look things up.',
        'The project does not answer for about a minute.',
      ],
    },
    'remove-copy': {
      title:
        move?.state === 'undone'
          ? `Remove the Postgres ${move.to} copy`
          : `Remove the old Postgres ${move?.from ?? ''} database`,
      description: 'This frees its disk space and cannot be undone.',
      action: 'Remove it',
      danger: true,
      points:
        move?.state === 'undone'
          ? [
              `The Postgres ${move.to} database, with what was written to it between ${when(move.movedAt)} and ${when(move.undoneAt)}, is deleted.`,
              'The backup that was made before you went back stays on the Backups page.',
              `Afterwards the project can move to Postgres ${data.newest} again.`,
            ]
          : [
              `Going back to Postgres ${move?.from ?? ''} is no longer possible.`,
              'Your project, its current database and its backups are not touched.',
            ],
    },
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="max-w-2xl">
        <h1 className="heading-title m-0 flex items-center gap-3">
          Postgres version
          {data?.major && <Badge>Postgres {data.major}</Badge>}
        </h1>
        <p className="m-0 mt-1 text-sm text-foreground-light">
          The database this project runs on. Socket never changes it by itself: an update leaves
          every project on the version it has.
        </p>
      </div>

      {isPending && <GenericSkeletonLoader />}
      {error && (
        <Admonition
          type={busy ? 'default' : 'warning'}
          title={busy ? 'The database is being switched' : 'Could not load the Postgres version'}
          description={
            busy
              ? 'The dashboard has no database for a moment. This page goes on by itself.'
              : error.message
          }
        />
      )}

      {data?.job && showJob(data.job, new Date()) && <BackupProgress job={data.job} />}
      {data && !data.job && busy && (
        <Admonition
          type="default"
          title="A backup or restore is running"
          description="The database can be moved when it has finished."
        />
      )}
      {data?.unavailable && !moving && (
        <Admonition type="warning" title="Not possible right now" description={data.unavailable} />
      )}
      {move?.stuck && move.error && !moving && (
        <Admonition type="destructive" title="This project needs a look" description={move.error} />
      )}

      {data && view === 'shared' && (
        <Admonition
          type="default"
          title="This project uses the default project's database"
          description="It is of the older kind without a database of its own, and moves together with the default project."
        />
      )}

      {data && view === 'can-move' && !moving && (
        <Section title={`Postgres ${data.newest} is available`}>
          <p className="m-0 max-w-2xl text-sm text-foreground-light">
            It is faster with large queries and keeps getting fixes for longer. Your apps connect as
            before: address, passwords, keys and everything in the database stay the same. Check
            first what the move means for this project. The check changes nothing.
          </p>
          {data.check && (
            <div aria-live="polite" className="flex flex-col gap-3">
              {data.check.ok ? (
                <>
                  <p className="m-0 text-sm text-foreground">
                    This project can move. Checked {when(data.check.at)}.
                  </p>
                  <Points items={checkFacts(data.check)} />
                </>
              ) : (
                <>
                  <p className="m-0 text-sm text-foreground">
                    This project cannot move yet. Nothing was changed.
                  </p>
                  <Points items={data.check.problems} />
                </>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type={data.check?.ok ? 'default' : 'primary'}
              loading={isChecking}
              disabled={busy || !!data.unavailable}
              onClick={() => check(undefined, { onError: (e) => toast.error(e.message) })}
            >
              {data.check ? 'Check again' : 'Check this project'}
            </Button>
            {data.check?.ok && (
              <Button
                type="primary"
                disabled={busy || isChecking || !!data.unavailable}
                onClick={() => setAsking('move')}
              >
                Move to Postgres {data.newest}
              </Button>
            )}
          </div>
        </Section>
      )}

      {data && move && view === 'moved' && !moving && (
        <Section title={`Moved from Postgres ${move.from} on ${when(move.movedAt)}`}>
          <p className="m-0 max-w-2xl text-sm text-foreground-light">
            {comparedText(move)} The old database is still on the server. Keep it until your apps
            have run well for a while, then remove it to free its disk space.
          </p>
          {!!move.notes?.length && <Points items={move.notes} />}
          <div className="flex flex-wrap gap-2">
            <Button
              type="default"
              disabled={busy || !!data.unavailable}
              onClick={() => setAsking('undo')}
            >
              Go back to Postgres {move.from}
            </Button>
            <Button
              type="default"
              disabled={busy || !!data.unavailable}
              onClick={() => setAsking('remove-copy')}
            >
              Remove the old database
            </Button>
          </div>
        </Section>
      )}

      {data && move && view === 'went-back' && !moving && (
        <Section title={`Back on Postgres ${move.from} since ${when(move.undoneAt)}`}>
          <p className="m-0 max-w-2xl text-sm text-foreground-light">
            {move.backupAtUndo ? (
              <>
                What was written on Postgres {move.to} is in the backup of {when(move.undoneAt)} on
                the{' '}
                <Link
                  href={`/project/${projectRef}/database/backups/scheduled`}
                  className="text-foreground underline underline-offset-2"
                >
                  Backups page
                </Link>
                . Restore it into a new project to look things up.
              </>
            ) : (
              <>What was written on Postgres {move.to} is only in the copy that is kept.</>
            )}{' '}
            The Postgres {move.to} copy is still on the server. Remove it to free its disk space,
            and before you move again.
          </p>
          <div>
            <Button
              type="default"
              disabled={busy || !!data.unavailable}
              onClick={() => setAsking('remove-copy')}
            >
              Remove the Postgres {move.to} copy
            </Button>
          </div>
        </Section>
      )}

      {data && view === 'newest' && !moving && (
        <Section title="This is the newest version">
          <p className="m-0 max-w-2xl text-sm text-foreground-light">
            There is nothing to do. When Socket runs a newer one, this page offers the move.
          </p>
        </Section>
      )}

      {dialog && (
        <ConfirmPostgresDialog
          key={asking ?? 'none'}
          open={asking !== null}
          {...dialog[asking ?? 'move']}
          projectName={projectName}
          isPending={isActing}
          onClose={() => setAsking(null)}
          onConfirm={() =>
            asking &&
            act(asking, {
              onSuccess: () => {
                if (asking === 'remove-copy') toast.success('The copy is removed')
                setAsking(null)
              },
              onError: (e) => toast.error(e.message),
            })
          }
        />
      )}
    </div>
  )
}

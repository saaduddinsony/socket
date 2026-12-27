import { ArrowLeft, Check, Loader2, Minus, Pencil, Plus, RefreshCw } from 'lucide-react'
import Link from 'next/link'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, Checkbox_Shadcn_, cn } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  useMergeMutation,
  useMergePreviewQuery,
  type MergeDirection,
  type MergePreview,
  type MergeResult,
  type Resolution,
  type SocketBranch,
} from '@/data/branches/socket-branching'

type Step = MergePreview['plan']['steps'][number]
type Conflict = MergePreview['plan']['conflicts'][number]

const WORDS = {
  merge: {
    title: (name: string) => `Merge "${name}" into production`,
    intro: 'What this branch changed since it was made, and what a merge would do to production.',
    source: 'the branch',
    target: 'production',
    action: 'Merge into production',
    done: 'Merged into production',
  },
  update: {
    title: (name: string) => `Update "${name}" from production`,
    intro:
      'What changed in production since this branch was made, and what bringing it over would do to the branch.',
    source: 'production',
    target: 'the branch',
    action: 'Update the branch',
    done: 'The branch is up to date',
  },
} as const

const CHANGE_WORDS = { added: 'added it', changed: 'changed it', removed: 'removed it' } as const

function StepIcon({ action }: { action: Step['action'] }) {
  const Icon = action === 'create' ? Plus : action === 'drop' ? Minus : Pencil
  return <Icon size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-foreground-light" />
}

function StepRow({
  step,
  confirmed,
  onConfirm,
}: {
  step: Step
  confirmed: boolean
  onConfirm: (value: boolean) => void
}) {
  return (
    <li className={cn('flex flex-col gap-2 px-6 py-3', step.destructive && 'bg-destructive-200')}>
      <div className="flex items-start gap-3">
        <StepIcon action={step.action} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-words text-sm text-foreground">{step.title}</span>
            {step.destructive && <Badge variant="destructive">Deletes or converts data</Badge>}
          </div>
          {step.warning && <p className="text-sm text-foreground-light">{step.warning}</p>}
          <details>
            <summary className="cursor-pointer text-xs text-foreground-lighter">
              Show the SQL
            </summary>
            <pre className="mt-2 overflow-x-auto rounded-md border bg-surface-75 p-3 text-xs text-foreground-light">
              {step.sql.map((statement) => `${statement};`).join('\n\n')}
            </pre>
          </details>
          {step.destructive && (
            <label className="mt-1 flex items-start gap-3 text-sm">
              <Checkbox_Shadcn_
                className="mt-0.5"
                checked={confirmed}
                onCheckedChange={(checked) => onConfirm(checked === true)}
              />
              <span className="text-foreground">
                Yes, do this. I know it can only be undone from the backup.
              </span>
            </label>
          )}
        </div>
      </div>
    </li>
  )
}

function ConflictRow({
  conflict,
  words,
  choice,
  onChoose,
}: {
  conflict: Conflict
  words: (typeof WORDS)[MergeDirection]
  choice: Resolution | undefined
  onChoose: (choice: Resolution) => void
}) {
  const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
  return (
    <li className="flex flex-col gap-2 px-6 py-3">
      <p className="break-words text-sm text-foreground">{capital(conflict.title)}</p>
      <p className="text-sm text-foreground-light">
        {capital(words.source)} {CHANGE_WORDS[conflict.source]}, and {words.target}{' '}
        {CHANGE_WORDS[conflict.target]} in another way.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type={choice === 'source' ? 'primary' : 'default'}
          size="tiny"
          onClick={() => onChoose('source')}
        >
          Use the version of {words.source}
        </Button>
        <Button
          type={choice === 'target' ? 'primary' : 'default'}
          size="tiny"
          onClick={() => onChoose('target')}
        >
          Keep the version of {words.target}
        </Button>
      </div>
      {choice === 'source' && (
        <p className="text-xs text-foreground-lighter">{conflict.ifSourceWins}</p>
      )}
    </li>
  )
}

export const SocketMerge = ({
  branch,
  projectRef,
  direction,
}: {
  branch: SocketBranch
  projectRef: string
  direction: MergeDirection
}) => {
  const words = WORDS[direction]
  const [resolutions, setResolutions] = useState<Record<string, Resolution>>({})
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({})
  const [asking, setAsking] = useState(false)
  const [result, setResult] = useState<MergeResult | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  const variables = { projectRef, branchId: branch.id, direction, resolutions }
  const { data: preview, error, isFetching, refetch } = useMergePreviewQuery(variables)
  const { mutate: merge, isPending: isMerging } = useMergeMutation()

  const plan = preview?.plan
  const destructive = useMemo(() => plan?.steps.filter((step) => step.destructive) ?? [], [plan])
  const unconfirmed = destructive.filter((step) => !confirmed[step.id])
  const checkFailed = preview?.check.state === 'failed'
  const hasSteps = (plan?.steps.length ?? 0) > 0

  const blocked = !plan
    ? 'The changes are still being worked out.'
    : plan.conflicts.length > 0
      ? 'Choose a version for each thing both sides changed.'
      : !hasSteps
        ? null
        : !preview!.backups.enabled
          ? `A backup of ${words.target} cannot be taken on this server, so nothing is merged.`
          : checkFailed
            ? `These changes do not work on ${words.target} as it is now. Fix that first.`
            : unconfirmed.length > 0
              ? 'Tick each change that deletes or converts data.'
              : null

  const run = () => {
    if (!plan) return
    setFailure(null)
    merge(
      {
        ...variables,
        hash: plan.hash,
        confirmed: destructive.filter((step) => confirmed[step.id]).map((step) => step.id),
      },
      {
        onSuccess: (data) => {
          setAsking(false)
          setResult(data)
          setConfirmed({})
          toast.success(data.merged ? words.done : data.message)
          refetch()
        },
        onError: (mergeError) => {
          setAsking(false)
          setFailure(mergeError.message)
          refetch()
        },
      }
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
      <div className="flex flex-col gap-4">
        <div>
          <Button asChild type="default" size="tiny" icon={<ArrowLeft size={14} />}>
            <Link href={`/project/${projectRef}/branches`}>Back to branches</Link>
          </Button>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="heading-title break-words">{words.title(branch.name)}</h1>
            <p className="max-w-2xl text-sm text-foreground-light">{words.intro}</p>
          </div>
          <Button
            type="default"
            icon={<RefreshCw size={14} />}
            loading={isFetching}
            onClick={() => refetch()}
          >
            Check again
          </Button>
        </div>
      </div>

      {result?.merged && (
        <Admonition
          type="default"
          title={words.done}
          description={
            <>
              {result.message} You find it under Database, Backups
              {direction === 'update' ? ' of the branch' : ''}.
            </>
          }
        />
      )}

      {failure && (
        <Admonition type="destructive" title="Nothing was changed" description={failure} />
      )}

      {error && (
        <Admonition
          type="warning"
          title="The changes could not be worked out"
          description={error.message}
        />
      )}

      {!preview && !error && (
        <Card>
          <CardContent>
            <GenericSkeletonLoader />
          </CardContent>
        </Card>
      )}

      {plan && plan.conflicts.length > 0 && (
        <section className="flex flex-col gap-3" aria-label="Changed on both sides">
          <div>
            <h2 className="text-base text-foreground">Changed on both sides</h2>
            <p className="text-sm text-foreground-light">
              {plan.conflicts.length === 1
                ? 'One thing was'
                : `${plan.conflicts.length} things were`}{' '}
              changed in {words.source} and in {words.target}. Choose which version stays.
            </p>
          </div>
          <Card>
            <CardContent className="p-0">
              <ul className="flex flex-col divide-y divide-border">
                {plan.conflicts.map((conflict) => (
                  <ConflictRow
                    key={conflict.key}
                    conflict={conflict}
                    words={words}
                    choice={resolutions[conflict.key]}
                    onChoose={(choice) =>
                      setResolutions((current) => ({ ...current, [conflict.key]: choice }))
                    }
                  />
                ))}
              </ul>
            </CardContent>
          </Card>
        </section>
      )}

      {plan && (
        <section className="flex flex-col gap-3" aria-label="Changes">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base text-foreground">
              {hasSteps
                ? `${plan.steps.length} ${plan.steps.length === 1 ? 'change' : 'changes'} to ${words.target}`
                : `Nothing to ${direction === 'merge' ? 'merge' : 'bring over'}`}
            </h2>
            {preview.check.state === 'passed' && (
              <span className="flex items-center gap-2 text-sm text-foreground-light">
                <Check size={14} className="text-brand-600" />
                Tried on {words.target} and undone again: it works
              </span>
            )}
          </div>

          {checkFailed && (
            <Admonition
              type="destructive"
              title={`These changes do not work on ${words.target} as it is now`}
              description={
                <>
                  They were tried on {words.target} and undone again, so nothing changed. The
                  database said: <code className="text-code-inline">{preview.check.message}</code>
                </>
              }
            />
          )}
          {preview.check.state === 'skipped' && preview.check.message && (
            <Admonition type="warning" title="Not tried out" description={preview.check.message} />
          )}

          {hasSteps ? (
            <Card>
              <CardContent className="p-0">
                <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-[inherit]">
                  {plan.steps.map((step) => (
                    <StepRow
                      key={step.id}
                      step={step}
                      confirmed={!!confirmed[step.id]}
                      onConfirm={(value) =>
                        setConfirmed((current) => ({ ...current, [step.id]: value }))
                      }
                    />
                  ))}
                </ul>
              </CardContent>
            </Card>
          ) : (
            plan.conflicts.length === 0 && (
              <p className="text-sm text-foreground-light">
                {direction === 'merge'
                  ? 'The structure of this branch has not changed since it was made or last merged.'
                  : 'Production has not changed in a way this branch lacks.'}
              </p>
            )
          )}
        </section>
      )}

      {plan && plan.notes.length > 0 && (
        <section className="flex flex-col gap-3" aria-label="Left as it is">
          <div>
            <h2 className="text-base text-foreground">Left as it is</h2>
            <p className="text-sm text-foreground-light">
              These differences are not carried over. Make them by hand if you need them.
            </p>
          </div>
          <Card>
            <CardContent className="p-0">
              <ul className="flex flex-col divide-y divide-border">
                {plan.notes.map((note) => (
                  <li key={note.key} className="flex flex-col gap-1 px-6 py-3">
                    <span className="break-words text-sm text-foreground">{note.title}</span>
                    <span className="text-sm text-foreground-light">{note.reason}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </section>
      )}

      {plan && hasSteps && (
        <section className="flex flex-col gap-3" aria-label="The whole script">
          <details>
            <summary className="cursor-pointer text-sm text-foreground">
              The whole script, in the order it runs
            </summary>
            <pre className="mt-3 max-h-[480px] overflow-auto rounded-md border bg-surface-75 p-4 text-xs text-foreground-light">
              {plan.sql}
            </pre>
          </details>
        </section>
      )}

      {plan && (
        <Card>
          <CardContent className="flex flex-col gap-4">
            <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-foreground-light">
              <li>A backup of {words.target} is taken first. Without it nothing is changed.</li>
              <li>All changes are made together. If one fails, none of them is kept.</li>
              <li>
                Only structure is carried over: tables, columns, functions, policies and buckets.
                Rows, users and files are never copied by a merge.
              </li>
            </ul>
            <div className="flex flex-wrap items-center justify-end gap-3">
              {blocked && hasSteps && <p className="text-sm text-foreground-light">{blocked}</p>}
              {isMerging && (
                <span className="flex items-center gap-2 text-sm text-foreground-light">
                  <Loader2 size={14} className="animate-spin" />
                  Backing up, then changing {words.target}
                </span>
              )}
              <Button
                type="primary"
                disabled={!!blocked || !hasSteps || isFetching}
                loading={isMerging}
                onClick={() => setAsking(true)}
              >
                {words.action}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <ConfirmationModal
        visible={asking}
        title={words.action}
        confirmLabel={words.action}
        confirmLabelLoading="Working"
        loading={isMerging}
        onCancel={() => setAsking(false)}
        onConfirm={run}
      >
        <p className="text-sm text-foreground-light">
          {plan?.steps.length === 1 ? '1 change is' : `${plan?.steps.length ?? 0} changes are`} made
          to {words.target}
          {destructive.length > 0
            ? `, ${destructive.length} of which ${destructive.length === 1 ? 'deletes or converts' : 'delete or convert'} data`
            : ''}
          . A backup is taken first.
        </p>
      </ConfirmationModal>
    </div>
  )
}

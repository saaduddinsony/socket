import { useParams } from 'common'
import { ExternalLink, GitPullRequest, RefreshCw } from 'lucide-react'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, CardContent, Checkbox_Shadcn_, Input_Shadcn_ } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import BranchLayout from '@/components/layouts/BranchLayout/BranchLayout'
import { DefaultLayout } from '@/components/layouts/DefaultLayout'
import {
  usePullRequestApproveMutation,
  usePullRequestBranchesQuery,
  usePullRequestDisconnectMutation,
  usePullRequestSettingsMutation,
  usePullRequestSyncMutation,
  type PullRequestBranch,
  type WaitingPullRequest,
} from '@/data/branches/socket-branching'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { IS_PHP_EDITION } from '@/lib/edition'
import type { NextPageWithLayout } from '@/types'

const formatDate = (value: string | null | undefined) =>
  value
    ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : ''

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

function BranchRow({ branch }: { branch: PullRequestBranch }) {
  const state = branch.state ?? {}
  const beingMade = branch.status === 'CREATING_PROJECT' || branch.status === 'RUNNING_MIGRATIONS'
  const failedToStart =
    branch.status === 'MIGRATIONS_FAILED' || branch.status === 'FUNCTIONS_FAILED'
  const applied = state.applied ?? []
  const safeUrl = state.url && /^https:\/\//.test(state.url) ? state.url : undefined

  return (
    <li className="flex flex-col gap-2 px-6 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <GitPullRequest size={14} className="shrink-0 text-foreground-lighter" />
        <span className="min-w-0 break-words text-sm text-foreground">
          #{branch.number} {state.title ?? ''}
        </span>
        {beingMade && <Badge variant="default">Being made</Badge>}
        {failedToStart && <Badge variant="destructive">Could not be made</Badge>}
        {!beingMade && !failedToStart && state.error && (
          <Badge variant="destructive">A migration failed</Badge>
        )}
        {!beingMade && !failedToStart && !state.error && state.sha && (
          <Badge variant="success">Up to date</Badge>
        )}
        {!beingMade && !failedToStart && !state.error && !state.sha && (
          <Badge variant="default">Waiting for the next check</Badge>
        )}
      </div>
      <p className="text-xs text-foreground-lighter">
        Branch {branch.name}.{' '}
        {applied.length === 0
          ? 'No migration files have run on it.'
          : `${applied.length} migration ${applied.length === 1 ? 'file has' : 'files have'} run on it.`}
        {state.checked_at ? ` Last looked at ${formatDate(state.checked_at)}.` : ''}
      </p>
      {failedToStart && (
        <p className="break-words text-sm text-foreground-light">
          {branch.detail ? `${branch.detail}. ` : ''}Delete this branch on the Branches page and it
          is made again at the next check.
        </p>
      )}
      {state.error && <p className="break-words text-sm text-foreground-light">{state.error}</p>}
      {(state.changed ?? []).length > 0 && (
        <p className="break-words text-sm text-foreground-light">
          Changed after they ran, and not run again: {state.changed!.map(fileName).join(', ')}.
          Delete the branch and it is made again with the files as they are now.
        </p>
      )}
      {applied.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-foreground-lighter">
            Show the files that ran
          </summary>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-5 font-mono text-xs text-foreground-light">
            {applied.map((file) => (
              <li key={file} className="break-all">
                {fileName(file)}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {branch.project_ref && !beingMade && !failedToStart && (
          <>
            <Button asChild size="tiny" type="default">
              <Link href={`/project/${branch.project_ref}`}>Open the branch</Link>
            </Button>
            <Button asChild size="tiny" type="default">
              <Link href={`/project/${branch.project_ref}/merge`}>Review and merge</Link>
            </Button>
          </>
        )}
        {safeUrl && (
          <Button asChild size="tiny" type="text" iconRight={<ExternalLink size={12} />}>
            <a href={safeUrl} target="_blank" rel="noreferrer noopener">
              Pull request on GitHub
            </a>
          </Button>
        )}
      </div>
    </li>
  )
}

function WaitingRow({ entry, projectRef }: { entry: WaitingPullRequest; projectRef: string }) {
  const { mutate: approve, isPending } = usePullRequestApproveMutation()
  const safeUrl = /^https:\/\//.test(entry.url) ? entry.url : undefined

  return (
    <li className="flex flex-col gap-2 px-6 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <GitPullRequest size={14} className="shrink-0 text-foreground-lighter" />
        <span className="min-w-0 break-words text-sm text-foreground">
          #{entry.number} {entry.title}
        </span>
        {entry.reason === 'approval' ? (
          <Badge variant="warning">Needs your yes</Badge>
        ) : (
          <Badge variant="default">Waiting for a free place</Badge>
        )}
      </div>
      {entry.reason === 'approval' ? (
        <p className="break-words text-sm text-foreground-light">
          {entry.author ? `Opened by ${entry.author}. ` : ''}None of its SQL has run. Read the files
          on GitHub first: once you say yes, the SQL files of commit {entry.sha.slice(0, 7)} run on
          a branch of this server.{' '}
          {IS_PHP_EDITION
            ? 'On MySQL and MariaDB they reach nothing but that branch. On Postgres they run as the database user that owns production too, so read them as if they ran there.'
            : "They cannot touch production's data, read files or start programs, but they can use extensions that call other servers."}{' '}
          A newer commit will ask again.
        </p>
      ) : (
        <p className="break-words text-sm text-foreground-light">
          This project already has as many pull request branches as it may have. It gets one when
          another pull request is closed, or when you raise the number above.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {safeUrl && (
          <Button asChild size="tiny" type="default" iconRight={<ExternalLink size={12} />}>
            <a href={`${safeUrl}/files`} target="_blank" rel="noreferrer noopener">
              Read the files on GitHub
            </a>
          </Button>
        )}
        {entry.reason === 'approval' && (
          <Button
            size="tiny"
            type="warning"
            loading={isPending}
            onClick={() =>
              approve(
                { projectRef, number: entry.number, sha: entry.sha },
                {
                  onSuccess: () =>
                    toast.success(`Pull request #${entry.number} runs at the next check.`),
                  onError: (e) => toast.error(e.message),
                }
              )
            }
          >
            Yes, run this commit&apos;s SQL on a branch
          </Button>
        )}
      </div>
    </li>
  )
}

const PullRequestBranchesPage: NextPageWithLayout = () => {
  const { ref = 'default' } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const projectRef = project?.parent_project_ref || ref

  const { data, isPending, error } = usePullRequestBranchesQuery(projectRef)
  const settings = data?.settings ?? null
  const branches = data?.branches ?? []
  const waiting = settings?.waiting ?? []

  const [repo, setRepo] = useState('')
  const [token, setToken] = useState('')
  const [path, setPath] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [reportStatus, setReportStatus] = useState(true)
  const [maxBranches, setMaxBranches] = useState('3')
  const [autoRunOwn, setAutoRunOwn] = useState(false)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)

  // Fill the form once per project with what is saved
  useEffect(() => {
    if (!data || loadedFor === projectRef) return
    setRepo(data.settings?.repo ?? '')
    setPath(data.settings?.migrations_path ?? data.default_migrations_path)
    setEnabled(data.settings?.enabled ?? true)
    setReportStatus(data.settings?.report_status ?? true)
    setMaxBranches(String(data.settings?.max_branches ?? 3))
    setAutoRunOwn(data.settings?.auto_run_own ?? false)
    setToken('')
    setLoadedFor(projectRef)
  }, [data, loadedFor, projectRef])

  const { mutate: save, isPending: isSaving } = usePullRequestSettingsMutation()
  const { mutate: disconnect, isPending: isDisconnecting } = usePullRequestDisconnectMutation()
  const { mutate: sync, isPending: isSyncing } = usePullRequestSyncMutation()

  const canSave = !!repo.trim() && (!!token.trim() || !!settings?.has_token)

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="heading-title">Pull requests</h1>
        <p className="max-w-2xl text-sm text-foreground-light">
          Connect a GitHub repository and every open pull request gets a branch of its own. The SQL
          files the pull request adds to the migrations folder are run on that branch, and the
          result is shown on the pull request. Production only changes when you review and merge a
          branch here.
        </p>
      </div>

      {error && (
        <Admonition
          type="warning"
          title="The settings could not be read"
          description={error.message}
        />
      )}

      <Card>
        <CardContent className="p-6">
          {isPending ? (
            <GenericSkeletonLoader />
          ) : (
            <form
              className="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault()
                if (!canSave) return
                save(
                  {
                    projectRef,
                    repo: repo.trim(),
                    ...(token.trim() ? { token: token.trim() } : {}),
                    migrations_path: path.trim(),
                    enabled,
                    report_status: reportStatus,
                    max_branches: Number(maxBranches),
                    auto_run_own: autoRunOwn,
                  },
                  {
                    onSuccess: () => {
                      setToken('')
                      toast.success('Saved. GitHub showed the repository to this token.')
                    },
                    onError: (e) => toast.error(e.message),
                  }
                )
              }}
            >
              <div className="grid gap-5 md:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <label htmlFor="pr-repo" className="text-sm text-foreground">
                    Repository
                  </label>
                  <Input_Shadcn_
                    id="pr-repo"
                    autoComplete="off"
                    placeholder="owner/name"
                    value={repo}
                    onChange={(event) => setRepo(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <label htmlFor="pr-path" className="text-sm text-foreground">
                    Migrations folder
                  </label>
                  <Input_Shadcn_
                    id="pr-path"
                    autoComplete="off"
                    placeholder={data?.default_migrations_path}
                    value={path}
                    onChange={(event) => setPath(event.target.value)}
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <label htmlFor="pr-token" className="text-sm text-foreground">
                  Access token
                </label>
                <Input_Shadcn_
                  id="pr-token"
                  type="password"
                  autoComplete="off"
                  placeholder={
                    settings?.has_token ? 'A token is saved. Type a new one to replace it.' : ''
                  }
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                />
                <p className="text-xs text-foreground-lighter">
                  A fine-grained token for this one repository with read access to Contents and Pull
                  requests. Add read and write access to Commit statuses if the result should show
                  on the pull request. It is stored encrypted and never shown again.
                </p>
              </div>

              <label className="flex items-start gap-3 text-sm">
                <Checkbox_Shadcn_
                  className="mt-0.5"
                  checked={enabled}
                  onCheckedChange={(checked) => setEnabled(checked === true)}
                />
                <span>
                  <span className="text-foreground">Make a branch for each open pull request</span>
                  <span className="block text-foreground-light">
                    Checked once a minute. Nothing of a pull request runs until you say yes to it on
                    this page, and a newer commit asks again. A branch never gets production&apos;s
                    rows, users or files, and it is deleted when its pull request is closed or
                    merged.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-3 text-sm">
                <Checkbox_Shadcn_
                  className="mt-0.5"
                  checked={autoRunOwn}
                  onCheckedChange={(checked) => setAutoRunOwn(checked === true)}
                />
                <span>
                  <span className="text-foreground">
                    Run pull requests from this repository&apos;s own branches without asking
                  </span>
                  <span className="block text-foreground-light">
                    {autoRunOwn
                      ? 'On: SQL from the repository’s own branches runs on a branch of this server with every new commit, and nobody is asked. Everyone who may push to the repository can do that. Pull requests from copies of the repository still ask.'
                      : `Off: every new commit of a pull request asks before its SQL runs. When this is on, SQL from the repository’s own branches runs without a yes for each commit. Turn it on only if everyone who may push to the repository may also run SQL on this server.${IS_PHP_EDITION ? ' It is not possible where Socket runs on Postgres.' : ''}`}
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-3 text-sm">
                <Checkbox_Shadcn_
                  className="mt-0.5"
                  checked={reportStatus}
                  onCheckedChange={(checked) => setReportStatus(checked === true)}
                />
                <span>
                  <span className="text-foreground">Show the result on the pull request</span>
                  <span className="block text-foreground-light">
                    A commit status called &quot;Socket branch&quot; says whether the migrations
                    ran.
                  </span>
                </span>
              </label>

              <div className="flex flex-col gap-2">
                <label htmlFor="pr-max" className="text-sm text-foreground">
                  Pull request branches at once
                </label>
                <Input_Shadcn_
                  id="pr-max"
                  type="number"
                  min={1}
                  max={20}
                  className="w-24"
                  value={maxBranches}
                  onChange={(event) => setMaxBranches(event.target.value)}
                />
                <p className="text-xs text-foreground-lighter">
                  {IS_PHP_EDITION
                    ? 'Each branch is a copy of the tables without their rows.'
                    : 'Each branch uses about 250 MB of memory and counts toward the number of projects this server may hold.'}{' '}
                  Further pull requests wait for a free place.
                </p>
              </div>

              {settings && (
                <p className="text-xs text-foreground-lighter">
                  {settings.last_checked_at
                    ? `Last checked ${formatDate(settings.last_checked_at)}.`
                    : 'Not checked yet.'}
                </p>
              )}
              {settings?.last_error && (
                <Admonition
                  type="warning"
                  title="The last check had a problem"
                  description={
                    <span className="whitespace-pre-wrap break-words">{settings.last_error}</span>
                  }
                />
              )}

              <div className="flex flex-wrap justify-end gap-2">
                {settings && (
                  <>
                    <Button
                      type="default"
                      htmlType="button"
                      loading={isDisconnecting}
                      onClick={() =>
                        disconnect(
                          { projectRef },
                          {
                            onSuccess: () => {
                              setLoadedFor(null)
                              toast.success(
                                'Disconnected. The token is deleted. Branches that exist stay until you delete them.'
                              )
                            },
                            onError: (e) => toast.error(e.message),
                          }
                        )
                      }
                    >
                      Disconnect
                    </Button>
                    <Button
                      type="default"
                      htmlType="button"
                      icon={<RefreshCw size={14} />}
                      loading={isSyncing}
                      onClick={() =>
                        sync(
                          { projectRef },
                          {
                            onSuccess: (result) =>
                              toast.success(
                                `Checked. ${result.created} made, ${result.applied} updated, ${result.removed} deleted.` +
                                  (result.errors.length
                                    ? ` ${result.errors.length} with a problem.`
                                    : '')
                              ),
                            onError: (e) => toast.error(e.message),
                          }
                        )
                      }
                    >
                      Check now
                    </Button>
                  </>
                )}
                <Button type="primary" htmlType="submit" loading={isSaving} disabled={!canSave}>
                  {settings ? 'Save' : 'Connect'}
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>

      {waiting.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <ul className="flex flex-col divide-y divide-border">
              {waiting.map((entry) => (
                <WaitingRow
                  key={`${entry.number}-${entry.sha}`}
                  entry={entry}
                  projectRef={projectRef}
                />
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {branches.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
              <GitPullRequest size={24} strokeWidth={1.5} className="text-foreground-lighter" />
              <p className="text-sm text-foreground">No pull request has a branch</p>
              <p className="max-w-sm text-sm text-foreground-light">
                {settings
                  ? 'Open a pull request in the repository and its branch appears here within a minute.'
                  : 'Connect a repository above to start.'}
              </p>
            </div>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {branches.map((branch) => (
                <BranchRow key={branch.id} branch={branch} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

PullRequestBranchesPage.getLayout = (page) => (
  <DefaultLayout>
    <BranchLayout>{page}</BranchLayout>
  </DefaultLayout>
)

export default PullRequestBranchesPage

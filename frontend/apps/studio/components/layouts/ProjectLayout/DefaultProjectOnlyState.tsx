import Link from 'next/link'
import { Button } from 'ui'

/**
 * Pages whose data still comes from the default project only. On a project with a stack
 * of its own they would show another project's data, so they say what they cover instead.
 */
const DEFAULT_PROJECT_ONLY: [prefix: string, feature: string][] = [
  ['/project/[ref]/database/mysql-connectors', 'Foreign tables from MySQL'],
  ['/project/[ref]/observability', 'Observability'],
  ['/project/[ref]/branches', 'Branches'],
  ['/project/[ref]/merge', 'Branches'],
  ['/project/[ref]/realtime', 'Realtime'],
  ['/project/[ref]/agents', 'Agents'],
  ['/project/[ref]/knowledge-bases', 'Knowledge bases'],
  ['/project/[ref]/orchestrations', 'Orchestrations'],
  ['/project/[ref]/workflows', 'Workflows'],
  ['/project/[ref]/runs', 'Runs'],
  ['/project/[ref]/sources', 'Sources'],
  ['/project/[ref]/compute', 'Compute'],
  ['/project/[ref]/infrastructure', 'Infrastructure'],
  ['/project/[ref]/storage/s3', 'Remote storage gateways'],
  ['/project/[ref]/settings/agents', 'Agent settings'],
  ['/project/[ref]/settings/knowledge', 'Knowledge base settings'],
  ['/project/[ref]/settings/llm-keys', 'LLM keys'],
  ['/project/[ref]/settings/sources', 'Source settings'],
  ['/project/[ref]/settings/tools', 'Tool settings'],
  ['/project/[ref]/settings/copilot', 'Copilot settings'],
  ['/project/[ref]/settings/compute-and-disk', 'Compute and disk'],
  ['/project/[ref]/settings/infrastructure', 'Infrastructure'],
]

/** The feature a page shows, when that feature only covers the default project. */
export function defaultProjectOnlyFeature(pathname: string): string | undefined {
  return DEFAULT_PROJECT_ONLY.find(
    ([prefix]) =>
      pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}-`)
  )?.[1]
}

export const DefaultProjectOnlyState = ({
  feature,
  projectName,
  logsHref,
}: {
  feature: string
  projectName?: string
  /** Logs are kept per project, so the Observability notice can point to them */
  logsHref?: string
}) => (
  <div className="flex h-full w-full items-center justify-center p-6">
    <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-default bg-surface-100 p-8 text-center">
      <p className="text-sm font-medium text-foreground">
        {feature}: for the default project only, for now
      </p>
      <p className="text-sm text-foreground-light">
        {projectName ? `"${projectName}"` : 'This project'} runs on a stack of its own. Its
        database, users, files and API keys are separate, and this page does not read from them yet,
        so nothing is shown here instead of another project's data.
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {logsHref && (
          <Button asChild type="primary">
            <Link href={logsHref}>Open this project's logs</Link>
          </Button>
        )}
        <Button asChild type="default">
          <Link href="/project/default">Open the default project</Link>
        </Button>
      </div>
    </div>
  </div>
)

import Link from 'next/link'
import { Button } from 'ui'

/**
 * Pages that a project with a stack of its own does not always have. Some belong to a
 * service the project can switch on (the third entry): they open when it is on, and say
 * how to switch it on when it is not. The rest still read from the default project only;
 * on another project they would show that project's data, so they say what they cover.
 */
const DEFAULT_PROJECT_ONLY: [prefix: string, feature: string, service?: string][] = [
  ['/project/[ref]/database/mysql-connectors', 'Foreign tables from MySQL'],
  ['/project/[ref]/realtime', 'Realtime', 'realtime'],
  ['/project/[ref]/agents', 'Agents', 'ai'],
  ['/project/[ref]/knowledge-bases', 'Knowledge bases', 'ai'],
  ['/project/[ref]/orchestrations', 'Orchestrations', 'ai'],
  ['/project/[ref]/workflows', 'Workflows', 'ai'],
  ['/project/[ref]/runs', 'Runs', 'ai'],
  ['/project/[ref]/sources', 'Sources', 'ai'],
  ['/project/[ref]/compute', 'Compute'],
  ['/project/[ref]/infrastructure', 'Infrastructure'],
  ['/project/[ref]/storage/s3', 'Remote storage gateways'],
  ['/project/[ref]/settings/agents', 'Agent settings', 'ai'],
  ['/project/[ref]/settings/knowledge', 'Knowledge base settings', 'ai'],
  ['/project/[ref]/settings/llm-keys', 'LLM keys', 'ai'],
  ['/project/[ref]/settings/sources', 'Source settings', 'ai'],
  ['/project/[ref]/settings/tools', 'Tool settings', 'ai'],
  ['/project/[ref]/settings/copilot', 'Copilot settings', 'ai'],
  ['/project/[ref]/settings/compute-and-disk', 'Compute and disk'],
  ['/project/[ref]/settings/infrastructure', 'Infrastructure'],
]

const entryFor = (pathname: string) =>
  DEFAULT_PROJECT_ONLY.find(
    ([prefix]) =>
      pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}-`)
  )

/** The feature a page shows, when that feature only covers the default project. */
export function defaultProjectOnlyFeature(pathname: string): string | undefined {
  return entryFor(pathname)?.[1]
}

/** The service a page belongs to, when a project switches that service on and off. */
export function pageService(pathname: string): string | undefined {
  return entryFor(pathname)?.[2]
}

const SERVICE_LABELS: Record<string, string> = { realtime: 'Realtime', ai: 'AI' }

/**
 * What a page of a project with a stack of its own shows instead of its content, if anything.
 * @param services  the project's switches, from its details
 */
export function heldBackPage(
  pathname: string,
  services: Record<string, boolean> | null | undefined
): { feature: string; service?: string; serviceLabel?: string } | undefined {
  const entry = entryFor(pathname)
  if (!entry) return undefined
  const [, feature, service] = entry
  if (!service) return { feature }
  if (services?.[service] === true) return undefined
  return { feature, service, serviceLabel: SERVICE_LABELS[service] ?? service }
}

/** A page of a service that is switched off for this project. */
export const ServiceOffState = ({
  feature,
  serviceLabel,
  projectRef,
  projectName,
  onJoinedServer = false,
}: {
  feature: string
  serviceLabel: string
  projectRef: string
  projectName?: string
  /** The project runs on another server than this one, which has no switch for the service */
  onJoinedServer?: boolean
}) => (
  <div className="flex h-full w-full items-center justify-center p-6">
    <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-default bg-surface-100 p-8 text-center">
      <p className="text-sm font-medium text-foreground">
        {feature === serviceLabel ? serviceLabel : `${feature}: ${serviceLabel}`}{' '}
        {onJoinedServer ? 'is for projects on the main server only' : 'is switched off for this project'}
      </p>
      <p className="text-sm text-foreground-light">
        {projectName ? `"${projectName}"` : 'This project'}{' '}
        {onJoinedServer
          ? 'runs on another server, with its database, Auth, Data API and files. To use this page, make a project on the main server.'
          : `runs its own services, apart from every other project, and each one takes memory on the server. Switch ${serviceLabel} on in the project settings to use this page.`}
      </p>
      {!onJoinedServer && (
        <Button asChild type="default">
          <Link href={`/project/${projectRef}/settings/general#services`}>Open the switches</Link>
        </Button>
      )}
    </div>
  </div>
)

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

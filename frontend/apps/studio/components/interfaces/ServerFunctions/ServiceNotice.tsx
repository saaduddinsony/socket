import Link from 'next/link'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/admonition'

import { useFunctionsStatusQuery } from '@/data/functions/functions-query'
import { IS_PHP_EDITION } from '@/lib/edition'

/**
 * Says so when the project's functions service does not answer. Functions can still be
 * written and saved then: they are kept in the database and start once the service runs.
 */
export const ServiceNotice = ({ projectRef }: { projectRef?: string }) => {
  const { data: status } = useFunctionsStatusQuery(projectRef)
  if (!status) return null

  if (IS_PHP_EDITION) {
    // Nothing starts later by itself there: an owner lets PHP run, or the host has Deno
    return status.running ? null : (
      <Admonition
        type="warning"
        title="No functions run here yet"
        description="What you write is saved. An owner can switch functions in PHP on, on the page with the list of functions. Functions in TypeScript need Deno 2.9 or later on this server."
      />
    )
  }

  if (status.reason === 'switched_off') {
    return (
      <Admonition
        type="default"
        title="Server functions are switched off for this project"
        description="They run in a service of the project's own, which takes about 60 MB of memory on the server. What you write here is saved, and starts running once the service is on."
      >
        <Button asChild type="default" className="mt-2">
          <Link href={`/project/${projectRef}/settings/general#services`}>Open the switches</Link>
        </Button>
      </Admonition>
    )
  }
  if (status.reason === 'joined_server') {
    return (
      <Admonition
        type="default"
        title="Server functions are for projects on the main server only"
        description="This project runs on another server. What you write here is saved, but it does not run."
      />
    )
  }
  if (!status.running) {
    return (
      <Admonition
        type="warning"
        title={
          status.reason === 'not_installed'
            ? 'Functions cannot run here yet'
            : 'The functions service is not answering'
        }
        description={
          <>
            {status.message} What you write here is saved and starts running once the service
            answers.
          </>
        }
      />
    )
  }
  if (status.shared) {
    return (
      <Admonition
        type="default"
        title="This project shares the first project's functions"
        description="It has no API of its own, so the functions, secrets and schedules here are those of the first project."
      />
    )
  }
  return null
}

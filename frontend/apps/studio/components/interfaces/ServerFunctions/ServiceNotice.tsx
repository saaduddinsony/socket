import { Admonition } from 'ui-patterns/admonition'

import { useFunctionsStatusQuery } from '@/data/functions/functions-query'

/**
 * Says so when the project's functions service does not answer. Functions can still be
 * written and saved then: they are kept in the database and start once the service runs.
 */
export const ServiceNotice = ({ projectRef }: { projectRef?: string }) => {
  const { data: status } = useFunctionsStatusQuery(projectRef)
  if (!status) return null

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

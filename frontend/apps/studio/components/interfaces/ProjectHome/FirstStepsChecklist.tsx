import { useQuery } from '@tanstack/react-query'
import { Check, ChevronRight, X } from 'lucide-react'
import Link from 'next/link'
import { Button, cn } from 'ui'

import {
  buildFirstSteps,
  countDone,
  FIRST_STEPS_SQL,
  type FirstStepsCounts,
} from './FirstStepsChecklist.utils'
import { executeSql } from '@/data/sql/execute-sql-query'
import { useLocalStorageQuery } from '@/hooks/misc/useLocalStorage'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { PROJECT_STATUS } from '@/lib/constants'

/**
 * A short list of what a new project needs before an app can use it. Each row
 * opens the page where the step is done, and is ticked from the project's own
 * state. It leaves the home page once every step is done or it is hidden.
 */
export const FirstStepsChecklist = ({ projectRef }: { projectRef?: string }) => {
  const { data: project } = useSelectedProjectQuery()
  const isActive = project?.status === PROJECT_STATUS.ACTIVE_HEALTHY

  const [hidden, setHidden, { isSuccess: hiddenLoaded }] = useLocalStorageQuery(
    `socket-first-steps-hidden-${projectRef}`,
    false
  )
  const [keysOpened, setKeysOpened] = useLocalStorageQuery(
    `socket-first-steps-keys-${projectRef}`,
    false
  )

  const { data: counts } = useQuery({
    queryKey: ['projects', projectRef, 'first-steps'],
    queryFn: async ({ signal }) => {
      const { result } = await executeSql<FirstStepsCounts[]>(
        {
          projectRef,
          connectionString: project?.connectionString,
          sql: FIRST_STEPS_SQL,
          queryKey: ['first-steps'],
        },
        signal
      )
      return result[0]
    },
    enabled: !!projectRef && isActive && hiddenLoaded && !hidden,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  })

  if (!projectRef || !hiddenLoaded || hidden || !counts) return null

  const steps = buildFirstSteps(projectRef, counts, keysOpened)
  const done = countDone(steps)
  if (done === steps.length) return null

  const next = steps.find((step) => !step.done)

  return (
    <section
      aria-labelledby="first-steps-title"
      data-testid="first-steps"
      className="rounded-3xl border border-default bg-surface-100 p-5 md:p-6"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="first-steps-title" className="text-base font-medium text-foreground">
            Get this project ready for your app
          </h2>
          <p className="mt-1 text-sm text-foreground-light">
            {done} of {steps.length} done. Everything here can be changed later.
          </p>
        </div>
        <Button
          type="text"
          className="rounded-full shrink-0"
          icon={<X size={14} />}
          onClick={() => setHidden(true)}
          aria-label="Hide these steps"
        >
          Hide
        </Button>
      </div>

      <div
        className="mt-4 h-1 w-full overflow-hidden rounded-full bg-surface-300"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={done}
        aria-label="Steps done"
      >
        <div
          className="h-full rounded-full bg-foreground transition-[width] duration-300 ease-out motion-reduce:transition-none"
          style={{ width: `${(done / steps.length) * 100}%` }}
        />
      </div>

      <ol className="mt-4 flex flex-col">
        {steps.map((step) => {
          const isNext = step.key === next?.key
          return (
            <li key={step.key} data-step={step.key} data-done={step.done}>
              <Link
                href={step.href}
                onClick={step.key === 'keys' ? () => setKeysOpened(true) : undefined}
                className={cn(
                  'group -mx-2 flex items-center gap-3 rounded-2xl px-2 py-2.5 transition-colors',
                  'hover:bg-surface-200 focus-visible:bg-surface-200 focus-visible:outline-none'
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
                    step.done
                      ? 'border-foreground bg-foreground text-background'
                      : isNext
                        ? 'border-foreground'
                        : 'border-strong'
                  )}
                >
                  {step.done && <Check size={12} strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      'block text-sm',
                      step.done ? 'text-foreground-lighter line-through' : 'text-foreground'
                    )}
                  >
                    {step.title}
                    <span className="sr-only">{step.done ? ' (done)' : ' (to do)'}</span>
                  </span>
                  {!step.done && (
                    <span className="block text-xs text-foreground-light">{step.description}</span>
                  )}
                </span>
                {!step.done && (
                  <ChevronRight
                    size={16}
                    aria-hidden="true"
                    className="shrink-0 text-foreground-lighter transition-transform group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none"
                  />
                )}
              </Link>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

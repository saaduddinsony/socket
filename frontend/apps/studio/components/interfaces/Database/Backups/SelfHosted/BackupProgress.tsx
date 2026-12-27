import { Check, Circle, Loader2, Minus, X } from 'lucide-react'
import { Card, CardContent, cn } from 'ui'

import { jobTitle, stepDetail, stepPercent } from './Backups.utils'
import type { BackupJob, BackupJobStep } from '@/lib/api/self-hosted/backups'

const StepIcon = ({ state }: { state: BackupJobStep['state'] }) => {
  const size = 'h-4 w-4 shrink-0'
  if (state === 'done') return <Check className={cn(size, 'text-foreground')} />
  if (state === 'running') return <Loader2 className={cn(size, 'animate-spin text-foreground')} />
  if (state === 'failed') return <X className={cn(size, 'text-destructive')} />
  if (state === 'skipped') return <Minus className={cn(size, 'text-foreground-muted')} />
  return <Circle className={cn(size, 'text-foreground-muted')} />
}

/** What the backup worker is doing, step by step, with what it has counted so far. */
export const BackupProgress = ({ job }: { job: BackupJob }) => (
  <Card aria-live="polite">
    <CardContent className="flex flex-col gap-4">
      <div>
        <p className="text-sm text-foreground m-0">{jobTitle(job)}</p>
        {job.state === 'failed' && job.error && (
          <p className="text-sm text-destructive mt-1 m-0">{job.error}</p>
        )}
      </div>
      <ol className="flex flex-col gap-3 m-0 p-0 list-none">
        {job.steps.map((step) => {
          const percent = stepPercent(step)
          const detail = stepDetail(step)
          return (
            <li key={step.key} className="flex items-start gap-3">
              <span className="mt-0.5">
                <StepIcon state={step.state} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span
                    className={cn(
                      'text-sm',
                      step.state === 'waiting' || step.state === 'skipped'
                        ? 'text-foreground-lighter'
                        : 'text-foreground'
                    )}
                  >
                    {step.label}
                  </span>
                  {detail && (
                    <span className="text-xs text-foreground-light tabular-nums">{detail}</span>
                  )}
                </div>
                {step.state === 'running' && percent !== null && (
                  <div
                    className="mt-2 h-1 w-full overflow-hidden rounded-full bg-surface-300"
                    role="progressbar"
                    aria-valuenow={percent}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={step.label}
                  >
                    <div
                      className="h-full rounded-full bg-foreground transition-[width] duration-300"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ol>
    </CardContent>
  </Card>
)

import { Check, CircleAlert, Loader2, Play, TriangleAlert, X } from 'lucide-react'
import { useState } from 'react'
import { Button, cn } from 'ui'

import { lineCount, ProgramText, VisibleText } from '@/components/interfaces/AI/Shared/ProgramText'
import type { ProjectCopilotChange } from '@/lib/ai-api'

/** SQL with more lines than this does not fit into its box, so the button names them all. */
const LINES_IN_VIEW = 13

interface ChangeCardProps {
  change: ProjectCopilotChange
  /** False while Copilot is still answering */
  canDecide: boolean
  onDecide: (change: ProjectCopilotChange, decision: 'run' | 'dismiss') => Promise<void>
  /** Offered after a failure */
  onAskForFix: () => void
}

const asText = (value: unknown) =>
  value === null || value === undefined
    ? 'NULL'
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value)

/** A change that Project Copilot wrote: what it does, its whole SQL, and what became of it. */
export function ChangeCard({ change, canDecide, onDecide, onAskForFix }: ChangeCardProps) {
  const [pressed, setPressed] = useState<'run' | 'dismiss' | null>(null)
  const { title, explanation, sql, removes, status, result } = change
  const waiting = status === 'waiting'
  const lines = lineCount(sql)

  const decide = async (decision: 'run' | 'dismiss') => {
    setPressed(decision)
    try {
      await onDecide(change, decision)
    } finally {
      setPressed(null)
    }
  }

  return (
    <section
      aria-label={`Change: ${title}`}
      className={cn(
        'flex flex-col gap-y-2.5 rounded-md border border-default bg-surface-100 p-3 text-xs',
        status === 'dismissed' && 'opacity-70'
      )}
    >
      <div className="flex flex-col gap-y-1">
        <h3 className="text-sm font-medium text-foreground break-words">
          <VisibleText text={title} />
        </h3>
        {explanation && (
          <p className="text-foreground-light break-words">
            <VisibleText text={explanation} />
          </p>
        )}
      </div>

      {/* A person has to be able to read all of what they say yes to */}
      <ProgramText code={sql} label="SQL of this change" className="max-h-[280px] p-2.5" />

      {removes && waiting && (
        <p className="flex items-start gap-x-1.5 text-warning-600">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
          This deletes something or opens access to more people. It can't be undone from here.
        </p>
      )}

      {waiting && (
        <div className="flex items-center gap-2">
          <Button
            type={removes ? 'danger' : 'primary'}
            size="tiny"
            icon={<Play size={12} />}
            disabled={!canDecide || pressed !== null}
            loading={pressed === 'run'}
            onClick={() => void decide('run')}
          >
            {lines > LINES_IN_VIEW ? `Run all ${lines.toLocaleString('en-US')} lines` : 'Run'}
          </Button>
          <Button
            type="default"
            size="tiny"
            disabled={!canDecide || pressed !== null}
            loading={pressed === 'dismiss'}
            onClick={() => void decide('dismiss')}
          >
            Dismiss
          </Button>
        </div>
      )}

      <div role="status" className="flex flex-col gap-y-2">
        {status === 'running' && (
          <p className="flex items-center gap-x-1.5 text-foreground-light">
            <Loader2 size={13} className="animate-spin" aria-hidden /> Running…
          </p>
        )}
        {status === 'dismissed' && (
          <p className="flex items-center gap-x-1.5 text-foreground-lighter">
            <X size={13} aria-hidden /> Dismissed. It didn't run.
          </p>
        )}
        {status === 'done' && (
          <>
            <p className="flex items-center gap-x-1.5 text-brand-600">
              <Check size={13} aria-hidden />
              {result?.rowCount
                ? `Done. It returned ${result.rowCount} ${result.rowCount === 1 ? 'row' : 'rows'}.`
                : 'Done. It returned no rows.'}
            </p>
            {!!result?.rows?.length && <Rows rows={result.rows} total={result.rowCount ?? 0} />}
          </>
        )}
        {status === 'failed' && (
          <>
            <p className="flex items-start gap-x-1.5 text-destructive-600">
              <CircleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
              {result?.unsure
                ? 'Nobody knows whether this ran.'
                : 'It failed, and nothing changed.'}
            </p>
            <pre className="max-h-40 overflow-auto rounded bg-surface-200 p-2 font-mono text-xs text-foreground-light whitespace-pre-wrap break-words">
              {result?.error}
            </pre>
            {!result?.unsure && (
              <Button
                type="default"
                size="tiny"
                className="self-start"
                disabled={!canDecide}
                onClick={onAskForFix}
              >
                Ask for a corrected change
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function Rows({ rows, total }: { rows: Record<string, unknown>[]; total: number }) {
  const columns = Object.keys(rows[0])
  return (
    <div className="flex flex-col gap-y-1">
      <div className="max-h-52 overflow-auto rounded border border-default" tabIndex={0}>
        <table className="w-full border-collapse font-mono text-xs">
          <thead className="sticky top-0 bg-surface-200 text-left text-foreground-light">
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col" className="px-2 py-1 font-normal whitespace-nowrap">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index} className="border-t border-default">
                {columns.map((column) => (
                  <td
                    key={column}
                    title={asText(row[column])}
                    className="max-w-[180px] truncate px-2 py-1 text-foreground"
                  >
                    {asText(row[column])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > rows.length && (
        <p className="text-foreground-lighter">
          The first {rows.length} of {total} rows.
        </p>
      )}
    </div>
  )
}

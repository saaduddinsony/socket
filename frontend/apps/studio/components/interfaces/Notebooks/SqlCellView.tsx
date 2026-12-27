import { ChartLine, Play, Square, Table2 } from 'lucide-react'
import { Button, cn } from 'ui'

import { CellChart } from './CellChart'
import { CellFrame, type CellActions } from './CellFrame'
import {
  describeRows,
  EDITOR_LINE_HEIGHT,
  editorHeight,
  isReadOnlyRefusal,
  type CellPatch,
  type CellRun,
} from './Notebook.utils'
import Results from '@/components/interfaces/SQLEditor/UtilityPanel/Results'
import CodeEditor from '@/components/ui/CodeEditor/CodeEditor'
import { suggestChart, type SqlCell } from '@/lib/notebooks/notebook'

interface SqlCellViewProps {
  cell: SqlCell
  run: CellRun | undefined
  allowChanges: boolean
  autoFocus: boolean
  actions: CellActions
  onChange: (patch: CellPatch) => void
  /** With SQL: only the selected part of the query */
  onRun: (sql?: string) => void
  onStop: () => void
}

export const SqlCellView = ({
  cell,
  run,
  allowChanges,
  autoFocus,
  actions,
  onChange,
  onRun,
  onStop,
}: SqlCellViewProps) => {
  const rows = run?.state === 'done' ? run.result.rows : undefined
  const isBusy = run?.state === 'running' || run?.state === 'waiting'
  const label = cell.title || 'Query'

  const showChart = () =>
    onChange({ view: 'chart', chart: cell.chart ?? (rows ? suggestChart(rows) : undefined) })

  return (
    <CellFrame
      label={label}
      actions={actions}
      header={
        <input
          value={cell.title ?? ''}
          onChange={(event) => onChange({ title: event.target.value || undefined })}
          maxLength={200}
          placeholder="Query"
          aria-label="Name of this query"
          className="min-w-0 flex-1 truncate border-none bg-transparent p-0 text-sm text-foreground outline-none placeholder:text-foreground-lighter focus:ring-0"
        />
      }
      controls={
        <>
          <div
            className="flex items-center rounded-full border p-0.5"
            role="group"
            aria-label="Show as"
          >
            <Button
              type={cell.view === 'table' ? 'default' : 'text'}
              size="tiny"
              className="rounded-full px-1.5"
              icon={<Table2 />}
              aria-label="Table"
              aria-pressed={cell.view === 'table'}
              onClick={() => onChange({ view: 'table' })}
            />
            <Button
              type={cell.view === 'chart' ? 'default' : 'text'}
              size="tiny"
              className="rounded-full px-1.5"
              icon={<ChartLine />}
              aria-label="Chart"
              aria-pressed={cell.view === 'chart'}
              onClick={showChart}
            />
          </div>
          {isBusy ? (
            <Button type="default" size="tiny" icon={<Square />} onClick={onStop}>
              Stop
            </Button>
          ) : (
            <Button
              type="default"
              size="tiny"
              icon={<Play />}
              disabled={!cell.source.trim()}
              onClick={() => onRun()}
              aria-label={`Run ${label}`}
            >
              Run
            </Button>
          )}
        </>
      }
    >
      <div style={{ height: editorHeight(cell.source) }} className="relative">
        <CodeEditor
          id={`notebook-cell-${cell.id}`}
          language="pgsql"
          autofocus={autoFocus}
          value={cell.source}
          onInputChange={(source) => onChange({ source: source ?? '' })}
          actions={{ runQuery: { enabled: true, callback: (sql: string) => onRun(sql) } }}
          options={{
            lineHeight: EDITOR_LINE_HEIGHT,
            padding: { top: 12, bottom: 12 },
            lineNumbersMinChars: 3,
            overviewRulerLanes: 0,
            renderLineHighlight: 'none',
            scrollbar: { alwaysConsumeMouseWheel: false },
            ariaLabel: `SQL of ${label}`,
          }}
        />
      </div>

      {run && (
        <div className="border-t" aria-live="polite">
          {run.state === 'waiting' && <Note>Waiting for the queries above</Note>}
          {run.state === 'running' && <Note>Running</Note>}
          {run.state === 'error' && (
            <div className="px-4 py-3 text-xs">
              <pre className="whitespace-pre-wrap break-words font-mono text-destructive-600">
                {run.message}
              </pre>
              {isReadOnlyRefusal(run.message, allowChanges) && (
                <p className="mt-2 text-foreground-light">
                  Queries here only read. Turn on “Allow changes” above to let them change data.
                </p>
              )}
            </div>
          )}
          {run.state === 'done' && (
            <>
              {rows!.length === 0 ? (
                <Note>It worked. There are no rows to show.</Note>
              ) : cell.view === 'chart' ? (
                <CellChart
                  rows={rows!}
                  label={label}
                  chart={cell.chart ?? { type: 'bar', x: '', y: [] }}
                  onChange={(chart) => onChange({ chart })}
                />
              ) : (
                <div
                  className={cn('flex flex-col [&_.rdg]:border-0')}
                  style={{ height: Math.min(rows!.length + 1, 11) * 35 + 12 }}
                >
                  <Results rows={rows!} />
                </div>
              )}
              <p className="border-t px-4 py-2 text-xs text-foreground-lighter">
                {describeRows(run.result)}
                {run.source.trim() !== cell.source.trim() && ' · the query changed since'}
              </p>
            </>
          )}
        </div>
      )}
      {!run && cell.view === 'chart' && (
        <div className="border-t">
          <Note>Run the query to draw the chart</Note>
        </div>
      )}
    </CellFrame>
  )
}

const Note = ({ children }: { children: string }) => (
  <p className="px-4 py-3 text-xs text-foreground-lighter">{children}</p>
)

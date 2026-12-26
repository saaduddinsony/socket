import dayjs from 'dayjs'
import { Table2 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Button, Card, cn } from 'ui'

import type { MetricPoint, Metrics } from '@/lib/api/self-hosted/metrics.types'

const SERIES_COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)']
const SERIES_COLOR_CLASSES =
  '[--series-1:#257de0] dark:[--series-1:#338ced] [--series-2:#f47230] dark:[--series-2:#e76624] [--series-3:#00b894] dark:[--series-3:#00a888]'

export type MetricSeries = {
  label: string
  /** undefined or null where nothing was measured, which leaves a gap */
  read: (point: MetricPoint) => number | null | undefined
}

interface MetricCardProps {
  title: string
  description?: string
  metrics?: Metrics
  /** At most three, so that they can be told apart */
  series: [MetricSeries, ...MetricSeries[]]
  format: (value: number) => string
  /** What the big number is: the newest value, or everything in the period added up */
  headline: 'latest' | 'total' | ReactNode
  /** Bars for amounts per period, lines for a level */
  type?: 'line' | 'bar'
  stacked?: boolean
  /** Shown instead of the chart when there is nothing in it */
  emptyMessage?: string
  /** Fixes the top of the scale, such as 100 for a percentage */
  max?: number
  className?: string
}

type Row = { at: number; [series: number]: number | null }

export const MetricCard = ({
  title,
  description,
  metrics,
  series,
  format,
  headline,
  type = 'line',
  stacked = false,
  max,
  emptyMessage = 'Nothing was measured in this period. Socket measures once a minute.',
  className,
}: MetricCardProps) => {
  const [showTable, setShowTable] = useState(false)

  const rows: Row[] = (metrics?.points ?? []).map((point) => {
    const row: Row = { at: Date.parse(point.at) }
    series.forEach(({ read }, i) => (row[i] = read(point) ?? null))
    return row
  })
  const measured = rows.filter((row) => series.some((_, i) => row[i] !== null))
  const sumOfRow = (row: Row) => series.reduce((sum, _, i) => sum + (row[i] ?? 0), 0)

  const value =
    headline === 'latest'
      ? measured.length > 0 && format(sumOfRow(measured[measured.length - 1]))
      : headline === 'total'
        ? measured.length > 0 && format(measured.reduce((sum, row) => sum + sumOfRow(row), 0))
        : headline

  const from = metrics ? Date.parse(metrics.from) : 0
  const to = metrics ? Date.parse(metrics.to) : 0
  const timeTicks = [0, 0.25, 0.5, 0.75, 1].map((part) => from + part * (to - from))
  const tickFormat = to - from > 24 * 60 * 60 * 1000 ? 'MMM D' : 'HH:mm'

  return (
    <Card className={cn('p-5', SERIES_COLOR_CLASSES, className)}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm text-foreground-light">{title}</h3>
          <p className="text-2xl mt-1 min-h-8">{value || '–'}</p>
          {description && <p className="text-xs text-foreground-lighter mt-1">{description}</p>}
        </div>
        {measured.length > 0 && (
          <Button
            type={showTable ? 'default' : 'text'}
            size="tiny"
            className="px-1.5"
            icon={<Table2 />}
            aria-label={`Show ${title} as a table`}
            aria-pressed={showTable}
            onClick={() => setShowTable((prev) => !prev)}
          />
        )}
      </div>

      {series.length > 1 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-xs text-foreground-light">
          {series.map(({ label }, i) => (
            <li key={label} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="w-2.5 h-2.5 rounded-sm"
                style={{ background: SERIES_COLORS[i] }}
              />
              {label}
            </li>
          ))}
        </ul>
      )}

      <div className="h-44 mt-4">
        {measured.length === 0 ? (
          <div className="h-full flex items-center justify-center text-center rounded border border-dashed px-6">
            <p className="text-xs text-foreground-lighter">{emptyMessage}</p>
          </div>
        ) : showTable ? (
          <div className="h-full overflow-auto rounded border" tabIndex={0}>
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-surface-200 text-left text-foreground-light">
                <tr>
                  <th className="px-3 py-1.5 font-normal">Time</th>
                  {series.map(({ label }) => (
                    <th key={label} className="px-3 py-1.5 font-normal text-right">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...measured].reverse().map((row) => (
                  <tr key={row.at} className="border-t">
                    <td className="px-3 py-1.5">{dayjs(row.at).format('MMM D, HH:mm')}</td>
                    {series.map(({ label }, i) => (
                      <td key={label} className="px-3 py-1.5 text-right">
                        {formatOrDash(row[i], format)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
              <CartesianGrid vertical={false} className="stroke-border" stroke="" />
              <XAxis
                dataKey="at"
                type="number"
                scale="time"
                domain={[from, to]}
                ticks={timeTicks}
                tickFormatter={(at) => dayjs(at).format(tickFormat)}
                tick={{ fontSize: 11 }}
                tickLine={false}
                axisLine={false}
                minTickGap={16}
              />
              <YAxis
                width={76}
                domain={[0, max ?? 'auto']}
                ticks={max ? [0, max / 2, max] : undefined}
                interval={0}
                tickFormatter={format}
                tick={{ fontSize: 11 }}
                tickLine={false}
                axisLine={false}
                tickCount={4}
              />
              <Tooltip
                isAnimationActive={false}
                cursor={{
                  className: 'stroke-foreground-muted fill-foreground/5',
                }}
                content={({ active, payload }) => {
                  const row = payload?.[0]?.payload as Row | undefined
                  if (!active || !row) return null
                  return (
                    <div className="rounded border bg-overlay px-3 py-2 text-xs shadow-md">
                      <p className="text-foreground-lighter mb-1">
                        {dayjs(row.at).format('MMM D, HH:mm')}
                      </p>
                      {series.map(({ label }, i) => (
                        <p key={label} className="flex items-center gap-2">
                          <span
                            aria-hidden
                            className="w-2 h-2 rounded-sm"
                            style={{ background: SERIES_COLORS[i] }}
                          />
                          <span className="text-foreground-light">{label}</span>
                          <span className="ml-auto pl-4">{formatOrDash(row[i], format)}</span>
                        </p>
                      ))}
                    </div>
                  )
                }}
              />
              {series.map(({ label }, i) => {
                const common = {
                  dataKey: i,
                  name: label,
                  isAnimationActive: false,
                  stackId: stacked ? 'all' : undefined,
                }
                if (type === 'bar') {
                  return (
                    <Bar
                      key={label}
                      {...common}
                      fill={SERIES_COLORS[i]}
                      maxBarSize={12}
                      radius={!stacked || i === series.length - 1 ? [2, 2, 0, 0] : 0}
                    />
                  )
                }
                if (stacked) {
                  return (
                    <Area
                      key={label}
                      {...common}
                      stroke={SERIES_COLORS[i]}
                      strokeWidth={2}
                      fill={SERIES_COLORS[i]}
                      fillOpacity={0.2}
                    />
                  )
                }
                return (
                  <Line
                    key={label}
                    dataKey={i}
                    name={label}
                    isAnimationActive={false}
                    stroke={SERIES_COLORS[i]}
                    strokeWidth={2}
                    // A single measurement has no line, so show it as a dot
                    dot={measured.length === 1}
                  />
                )
              })}
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
    </Card>
  )
}

const formatOrDash = (value: number | null | undefined, format: (value: number) => string) =>
  value === null || value === undefined ? '–' : format(value)

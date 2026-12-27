import dayjs from 'dayjs'
import { ChevronDown } from 'lucide-react'
import { useMemo } from 'react'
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
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'

import {
  isDateColumn,
  isNumericColumn,
  MAX_SERIES,
  parseTimestamp,
  toNumber,
  type NotebookChart,
  type Row,
} from '@/lib/notebooks/notebook'

const COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)']
const COLOR_CLASSES =
  '[--series-1:#257de0] dark:[--series-1:#338ced] [--series-2:#f47230] dark:[--series-2:#e76624] [--series-3:#00b894] dark:[--series-3:#00a888]'

const TYPES: Record<NotebookChart['type'], string> = { line: 'Line', bar: 'Bars', area: 'Area' }

const formatNumber = (value: number) =>
  value.toLocaleString(undefined, { maximumFractionDigits: 2 })
const formatShort = (value: number) =>
  value.toLocaleString(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const formatValue = (value: unknown) =>
  value === null || value === undefined
    ? '–'
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value)

const present = (times: number[]) => times.filter((time) => !Number.isNaN(time))

interface CellChartProps {
  rows: Row[]
  chart: NotebookChart
  label: string
  onChange: (chart: NotebookChart) => void
}

export const CellChart = ({ rows, chart, label, onChange }: CellChartProps) => {
  const columns = Object.keys(rows[0] ?? {})
  const numeric = useMemo(
    () => Object.keys(rows[0] ?? {}).filter((column) => isNumericColumn(rows, column)),
    [rows]
  )
  const y = chart.y.filter((column) => numeric.includes(column))
  const hasX = columns.includes(chart.x)
  const isDate = hasX && isDateColumn(rows, chart.x)
  const dates = isDate ? present(rows.map((row) => parseTimestamp(row[chart.x]))) : []
  const span = isDate
    ? dates.reduce((a, b) => Math.max(a, b)) - dates.reduce((a, b) => Math.min(a, b))
    : 0
  const dayOnly =
    isDate &&
    rows.every(
      (row) =>
        row[chart.x] === null || /^\d{4}-\d{2}-\d{2}([T ]00:00:00.*)?$/.test(String(row[chart.x]))
    )
  const dateFormat = dayOnly
    ? 'MMM D, YYYY'
    : span > 2 * 24 * 60 * 60 * 1000
      ? 'MMM D'
      : 'MMM D, HH:mm'

  const xLabel = (value: unknown) =>
    // A day without a time is that day everywhere, whatever the time zone of the reader
    isDate && value
      ? dayjs(dayOnly ? String(value).slice(0, 10) : parseTimestamp(value)).format(dateFormat)
      : formatValue(value)

  const data = rows.map((row, index) => {
    const point: Record<string, unknown> = { index, x: row[chart.x] }
    y.forEach((column, i) => (point[`y${i}`] = toNumber(row[column])))
    return point
  })
  const stacked = !!chart.stacked && y.length > 1 && chart.type !== 'line'

  return (
    <div className={cn('flex flex-col', COLOR_CLASSES)}>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Select_Shadcn_
          value={chart.type}
          onValueChange={(type) => onChange({ ...chart, type: type as NotebookChart['type'] })}
        >
          <SelectTrigger_Shadcn_ size="tiny" className="w-auto gap-2" aria-label="Kind of chart">
            <SelectValue_Shadcn_ />
          </SelectTrigger_Shadcn_>
          <SelectContent_Shadcn_>
            {Object.entries(TYPES).map(([type, name]) => (
              <SelectItem_Shadcn_ key={type} value={type}>
                {name}
              </SelectItem_Shadcn_>
            ))}
          </SelectContent_Shadcn_>
        </Select_Shadcn_>
        <span className="text-xs text-foreground-lighter">of</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="default" size="tiny" iconRight={<ChevronDown />} className="max-w-60">
              {y.length > 0 ? y.join(', ') : 'Pick numbers'}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-72 overflow-y-auto">
            {numeric.length === 0 && (
              <p className="px-2 py-1.5 text-xs text-foreground-lighter">No column holds numbers</p>
            )}
            {numeric.map((column) => {
              const checked = y.includes(column)
              return (
                <DropdownMenuCheckboxItem
                  key={column}
                  checked={checked}
                  disabled={!checked && y.length >= MAX_SERIES}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={(on) =>
                    onChange({
                      ...chart,
                      y: on ? [...y, column] : y.filter((name) => name !== column),
                    })
                  }
                >
                  {column}
                </DropdownMenuCheckboxItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="text-xs text-foreground-lighter">by</span>
        <Select_Shadcn_
          value={hasX ? chart.x : ''}
          onValueChange={(x) => onChange({ ...chart, x })}
        >
          <SelectTrigger_Shadcn_
            size="tiny"
            className="w-auto max-w-60 gap-2"
            aria-label="Column along the bottom"
          >
            <SelectValue_Shadcn_ placeholder="Pick a column" />
          </SelectTrigger_Shadcn_>
          <SelectContent_Shadcn_>
            {columns.map((column) => (
              <SelectItem_Shadcn_ key={column} value={column}>
                {column}
              </SelectItem_Shadcn_>
            ))}
          </SelectContent_Shadcn_>
        </Select_Shadcn_>
        {y.length > 1 && chart.type !== 'line' && (
          <Button
            type={stacked ? 'default' : 'text'}
            size="tiny"
            aria-pressed={stacked}
            onClick={() => onChange({ ...chart, stacked: !stacked })}
          >
            Stacked
          </Button>
        )}
      </div>

      {!hasX || y.length === 0 ? (
        <p className="px-4 py-10 text-center text-xs text-foreground-lighter">
          {numeric.length === 0
            ? 'This result has no column with numbers to draw.'
            : 'Pick what to draw, and the column along the bottom.'}
        </p>
      ) : (
        <div className="p-4">
          {y.length > 1 && (
            <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-light">
              {y.map((column, i) => (
                <li key={column} className="flex items-center gap-1.5">
                  <span
                    aria-hidden
                    className="h-2.5 w-2.5 rounded-sm"
                    style={{ background: COLORS[i] }}
                  />
                  {column}
                </li>
              ))}
            </ul>
          )}
          <div className="h-64" role="img" aria-label={`Chart: ${label}`}>
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid vertical={false} className="stroke-border" stroke="" />
                <XAxis
                  dataKey="index"
                  tickFormatter={(index) => {
                    const text = xLabel(data[index]?.x)
                    return text.length > 18 ? `${text.slice(0, 17)}…` : text
                  }}
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={24}
                />
                <YAxis
                  width={52}
                  tickFormatter={formatShort}
                  tick={{ fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  tickCount={5}
                />
                <Tooltip
                  isAnimationActive={false}
                  cursor={{ className: 'stroke-foreground-muted fill-foreground/5' }}
                  content={({ active, payload }) => {
                    const point = payload?.[0]?.payload
                    if (!active || !point) return null
                    return (
                      <div className="rounded border bg-overlay px-3 py-2 text-xs shadow-md">
                        <p className="mb-1 text-foreground-lighter">{xLabel(point.x)}</p>
                        {y.map((column, i) => (
                          <p key={column} className="flex items-center gap-2">
                            <span
                              aria-hidden
                              className="h-2 w-2 rounded-sm"
                              style={{ background: COLORS[i] }}
                            />
                            <span className="text-foreground-light">{column}</span>
                            <span className="ml-auto pl-4">
                              {typeof point[`y${i}`] === 'number'
                                ? formatNumber(point[`y${i}`])
                                : '–'}
                            </span>
                          </p>
                        ))}
                      </div>
                    )
                  }}
                />
                {y.map((column, i) => {
                  const common = {
                    key: column,
                    dataKey: `y${i}`,
                    name: column,
                    isAnimationActive: false,
                  }
                  if (chart.type === 'bar') {
                    return (
                      <Bar
                        {...common}
                        key={column}
                        stackId={stacked ? 'all' : undefined}
                        fill={COLORS[i]}
                        maxBarSize={28}
                        radius={!stacked || i === y.length - 1 ? [2, 2, 0, 0] : 0}
                      />
                    )
                  }
                  if (chart.type === 'area') {
                    return (
                      <Area
                        {...common}
                        key={column}
                        stackId={stacked ? 'all' : undefined}
                        stroke={COLORS[i]}
                        strokeWidth={2}
                        fill={COLORS[i]}
                        fillOpacity={0.2}
                      />
                    )
                  }
                  return (
                    <Line
                      {...common}
                      key={column}
                      stroke={COLORS[i]}
                      strokeWidth={2}
                      dot={data.length === 1}
                    />
                  )
                })}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  )
}

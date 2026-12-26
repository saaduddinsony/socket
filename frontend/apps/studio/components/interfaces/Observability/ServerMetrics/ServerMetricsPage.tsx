import { useParams } from 'common'
import dayjs from 'dayjs'
import { RefreshCw } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import {
  Button,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import AlertError from '@/components/ui/AlertError'
import { useServerMetricsQuery } from '@/data/analytics/server-metrics-query'
import {
  METRIC_RANGES,
  type MetricRange,
  type Metrics,
} from '@/lib/api/self-hosted/metrics.types'

interface ServerMetricsPageProps {
  title: string
  description: string
  children: (props: { metrics: Metrics; range: MetricRange }) => ReactNode
}

/** Title, period picker and loading states of a page with measurements. */
export const ServerMetricsPage = ({ title, description, children }: ServerMetricsPageProps) => {
  const { ref } = useParams()
  const [range, setRange] = useState<MetricRange>('60m')
  const { data, error, isError, isPending, isFetching, refetch } = useServerMetricsQuery(ref, range)

  return (
    <div className="flex flex-col gap-6 px-5 py-6 mx-auto w-full max-w-7xl">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl">{title}</h1>
          <p className="text-sm text-foreground-light mt-1">{description}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {data && (
            <p className="text-xs text-foreground-lighter tabular-nums whitespace-nowrap">
              {dayjs(data.from).format('MMM D, HH:mm')} to {dayjs(data.to).format('MMM D, HH:mm')}
            </p>
          )}
          <Select_Shadcn_ value={range} onValueChange={(value) => setRange(value as MetricRange)}>
            <SelectTrigger_Shadcn_ size="tiny" className="w-40" aria-label="Period">
              <SelectValue_Shadcn_ />
            </SelectTrigger_Shadcn_>
            <SelectContent_Shadcn_>
              {Object.entries(METRIC_RANGES).map(([value, { label }]) => (
                <SelectItem_Shadcn_ key={value} value={value}>
                  {label}
                </SelectItem_Shadcn_>
              ))}
            </SelectContent_Shadcn_>
          </Select_Shadcn_>
          <Button
            type="default"
            size="tiny"
            className="px-1.5"
            icon={<RefreshCw />}
            aria-label="Refresh"
            loading={isFetching}
            onClick={() => refetch()}
          />
        </div>
      </div>

      {isError ? (
        <AlertError error={error} subject="Failed to retrieve the measurements" />
      ) : isPending ? (
        <GenericSkeletonLoader />
      ) : (
        children({ metrics: data, range })
      )}
    </div>
  )
}

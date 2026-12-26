import { MetricCard } from './MetricCard'
import { formatCount, formatPercent, formatRate, formatSize } from './ServerMetrics.utils'
import type { Metrics } from '@/lib/api/self-hosted/metrics.types'

export const DatabaseCharts = ({ metrics }: { metrics: Metrics }) => {
  const { memory, disk, database } = metrics.points.at(-1) ?? {}

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <MetricCard
        title="CPU"
        metrics={metrics}
        stacked
        max={100}
        headline="latest"
        format={formatPercent}
        series={[
          { label: 'Programs', read: ({ cpu }) => cpu?.user },
          { label: 'System', read: ({ cpu }) => cpu?.system },
          { label: 'Waiting for the disk', read: ({ cpu }) => cpu?.iowait },
        ]}
      />
      <MetricCard
        title="Memory"
        description={
          memory &&
          `of ${formatSize(memory.total)}. The cache makes reads faster and is given back when programs need it.`
        }
        metrics={metrics}
        max={memory?.total}
        headline={memory && formatSize(memory.used)}
        format={formatSize}
        series={[
          { label: 'Used', read: (point) => point.memory?.used },
          { label: 'Cache', read: (point) => point.memory?.cache },
          { label: 'Swap', read: (point) => point.memory?.swap },
        ]}
      />
      <MetricCard
        title="Database connections"
        description={database && `of ${formatCount(database.maxConnections)} allowed`}
        metrics={metrics}
        headline="latest"
        format={formatCount}
        series={[
          {
            label: 'Connections',
            read: (point) => point.database?.connections,
          },
        ]}
      />
      <MetricCard
        title="Disk speed"
        metrics={metrics}
        headline="latest"
        format={formatRate}
        series={[
          { label: 'Read', read: ({ diskIo }) => diskIo?.readPerSecond },
          { label: 'Written', read: ({ diskIo }) => diskIo?.writtenPerSecond },
        ]}
      />
      <MetricCard
        title="Database size"
        metrics={metrics}
        headline="latest"
        format={formatSize}
        series={[{ label: 'Size', read: (point) => point.database?.sizeBytes }]}
      />
      <MetricCard
        title="Disk space"
        description={disk && `of ${formatSize(disk.size)}, by everything on this server`}
        metrics={metrics}
        max={disk?.size}
        headline="latest"
        format={formatSize}
        series={[{ label: 'Used', read: (point) => point.disk?.used }]}
      />
    </div>
  )
}

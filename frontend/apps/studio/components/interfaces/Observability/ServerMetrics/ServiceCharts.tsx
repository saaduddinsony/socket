import { MetricCard } from './MetricCard'
import { addUp, formatCount, formatMs, formatSize, sumServices } from './ServerMetrics.utils'
import type { ApiService, Metrics } from '@/lib/api/self-hosted/metrics.types'

interface ServiceChartsProps {
  metrics: Metrics
  services: readonly ApiService[]
}

/** Requests, errors, speed and traffic of one or more services, as the API gateway counted them. */
export const ServiceCharts = ({ metrics, services }: ServiceChartsProps) => {
  const total = addUp(metrics.points.map(({ api }) => sumServices(api, services)))

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <MetricCard
        title="Requests"
        metrics={metrics}
        type="bar"
        headline="total"
        format={formatCount}
        series={[
          {
            label: 'Requests',
            read: ({ api }) => sumServices(api, services)?.requests,
          },
        ]}
      />
      <MetricCard
        title="Failed requests"
        metrics={metrics}
        type="bar"
        stacked
        headline="total"
        format={formatCount}
        series={[
          {
            label: 'Rejected (4xx)',
            read: ({ api }) => sumServices(api, services)?.clientErrors,
          },
          {
            label: 'Server error (5xx)',
            read: ({ api }) => sumServices(api, services)?.serverErrors,
          },
        ]}
      />
      <MetricCard
        title="Average response time"
        emptyMessage="There were no requests to time in this period."
        metrics={metrics}
        headline={typeof total?.averageMs === 'number' && formatMs(total.averageMs)}
        format={formatMs}
        series={[
          {
            label: 'Response time',
            read: ({ api }) => sumServices(api, services)?.averageMs,
          },
        ]}
      />
      <MetricCard
        title="Traffic"
        metrics={metrics}
        type="bar"
        stacked
        headline="total"
        format={formatSize}
        series={[
          {
            label: 'Received',
            read: ({ api }) => sumServices(api, services)?.bytesIn,
          },
          {
            label: 'Sent',
            read: ({ api }) => sumServices(api, services)?.bytesOut,
          },
        ]}
      />
    </div>
  )
}

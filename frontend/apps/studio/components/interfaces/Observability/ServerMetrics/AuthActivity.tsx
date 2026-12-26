import { useParams } from 'common'

import { formatCount } from './ServerMetrics.utils'
import { StatCard } from './StatCard'
import AlertError from '@/components/ui/AlertError'
import { useAuthActivityQuery } from '@/data/analytics/server-metrics-query'
import { METRIC_RANGES, type MetricRange } from '@/lib/api/self-hosted/metrics.types'

export const AuthActivity = ({ range }: { range: MetricRange }) => {
  const { ref } = useParams()
  const { data, error, isError } = useAuthActivityQuery(ref, range)
  const period = METRIC_RANGES[range].label

  if (isError) return <AlertError error={error} subject="Failed to retrieve the Auth activity" />

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
      <StatCard
        title="New users"
        value={data && formatCount(data.newUsers)}
        description={data ? `${period}, of ${formatCount(data.totalUsers)} in total` : period}
      />
      <StatCard
        title="Sign-ins"
        value={data && formatCount(data.signIns)}
        description={`${period}, without people who signed out since`}
      />
      <StatCard
        title="Active users"
        value={data && formatCount(data.activeUsers)}
        description={`${period}, signed in or renewed a session`}
      />
      <StatCard
        title="Password resets"
        value={data && formatCount(data.passwordResets)}
        description={`${period}, users who were sent a reset email`}
      />
    </div>
  )
}

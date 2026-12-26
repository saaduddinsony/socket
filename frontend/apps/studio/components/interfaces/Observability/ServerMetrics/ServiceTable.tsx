import { Card, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'ui'

import { addUp, formatCount, formatMs, formatSize } from './ServerMetrics.utils'
import { API_SERVICES, type ApiService, type Metrics } from '@/lib/api/self-hosted/metrics.types'

const SERVICE_NAMES: Record<ApiService, string> = {
  rest: 'Data API',
  auth: 'Auth',
  storage: 'Storage',
  realtime: 'Realtime',
  ai: 'AI (agents and knowledge bases)',
}

export const ServiceTable = ({ metrics }: { metrics: Metrics }) => (
  <Card>
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Service</TableHead>
          <TableHead className="text-right">Requests</TableHead>
          <TableHead className="text-right">Rejected (4xx)</TableHead>
          <TableHead className="text-right">Server errors (5xx)</TableHead>
          <TableHead className="text-right">Average response time</TableHead>
          <TableHead className="text-right">Sent</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {API_SERVICES.map((service) => {
          const total = addUp(metrics.points.map(({ api }) => api?.[service]))
          return (
            <TableRow key={service}>
              <TableCell>{SERVICE_NAMES[service]}</TableCell>
              <TableCell className="text-right">
                {total ? formatCount(total.requests) : '–'}
              </TableCell>
              <TableCell className="text-right">
                {total ? formatCount(total.clientErrors) : '–'}
              </TableCell>
              <TableCell className="text-right">
                {total ? formatCount(total.serverErrors) : '–'}
              </TableCell>
              <TableCell className="text-right">
                {typeof total?.averageMs === 'number' ? formatMs(total.averageMs) : '–'}
              </TableCell>
              <TableCell className="text-right">
                {total ? formatSize(total.bytesOut) : '–'}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  </Card>
)

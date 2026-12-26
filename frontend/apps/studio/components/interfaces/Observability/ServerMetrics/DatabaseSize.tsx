import { useParams } from 'common'
import Link from 'next/link'
import { Card, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'ui'

import { formatPercent, formatSize } from './ServerMetrics.utils'
import AlertError from '@/components/ui/AlertError'
import { useDatabaseSizeQuery } from '@/data/analytics/server-metrics-query'

export const DatabaseSize = () => {
  const { ref } = useParams()
  const { data, error, isError } = useDatabaseSizeQuery(ref)

  if (isError) return <AlertError error={error} subject="Failed to retrieve the table sizes" />
  if (!data) return null

  return (
    <Card id="db-size">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Largest tables, with their indexes</TableHead>
            <TableHead className="text-right">Size</TableHead>
            <TableHead className="text-right">Share of {formatSize(data.sizeBytes)}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.largestTables.map(({ schema, name, id, bytes }) => (
            <TableRow key={id} className="tabular-nums">
              <TableCell>
                <Link
                  className="hover:underline"
                  href={`/project/${ref}/editor/${id}?schema=${encodeURIComponent(schema)}`}
                >
                  {schema}.{name}
                </Link>
              </TableCell>
              <TableCell className="text-right">{formatSize(bytes)}</TableCell>
              <TableCell className="text-right">
                {formatPercent((bytes / data.sizeBytes) * 100)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}

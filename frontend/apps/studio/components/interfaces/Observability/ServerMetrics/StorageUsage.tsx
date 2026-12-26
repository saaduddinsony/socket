import { useParams } from 'common'
import Link from 'next/link'
import { Card, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'ui'

import { formatCount, formatSize } from './ServerMetrics.utils'
import AlertError from '@/components/ui/AlertError'
import { useStorageUsageQuery } from '@/data/analytics/server-metrics-query'

export const StorageUsage = () => {
  const { ref } = useParams()
  const { data, error, isError } = useStorageUsageQuery(ref)

  if (isError) return <AlertError error={error} subject="Failed to retrieve the stored files" />
  if (!data) return null

  return (
    <Card>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Bucket</TableHead>
            <TableHead className="text-right">Files</TableHead>
            <TableHead className="text-right">Size</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.buckets.length === 0 && (
            <TableRow>
              <TableCell colSpan={3} className="text-foreground-lighter">
                There are no buckets yet
              </TableCell>
            </TableRow>
          )}
          {data.buckets.map(({ name, files, bytes }) => (
            <TableRow key={name} className="tabular-nums">
              <TableCell>
                <Link
                  className="hover:underline"
                  href={`/project/${ref}/storage/files/buckets/${encodeURIComponent(name)}`}
                >
                  {name}
                </Link>
              </TableCell>
              <TableCell className="text-right">{formatCount(files)}</TableCell>
              <TableCell className="text-right">{formatSize(bytes)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}

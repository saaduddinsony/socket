import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { getMetrics } from '@/lib/api/self-hosted/metrics'
import { ownStackRef } from '@/lib/api/self-hosted/project-stack'
import {
  METRIC_RANGES,
  type MetricPoint,
  type MetricRange,
} from '@/lib/api/self-hosted/metrics.types'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const percent = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : undefined)

const ATTRIBUTES: Record<
  string,
  {
    format: '%' | 'bytes' | ''
    read: (point: MetricPoint) => number | undefined
  }
> = {
  avg_cpu_usage: {
    format: '%',
    read: ({ cpu }) => cpu && cpu.user + cpu.system + cpu.iowait,
  },
  ram_usage: {
    format: '%',
    read: ({ memory }) => memory && percent(memory.used, memory.total),
  },
  disk_fs_size: { format: 'bytes', read: ({ disk }) => disk?.size },
  disk_fs_used: { format: 'bytes', read: ({ disk }) => disk?.used },
  // Everything on the disk that is not the database, such as Docker images and uploaded files
  disk_fs_used_system: {
    format: 'bytes',
    read: ({ disk, database }) =>
      disk && database && Math.max(0, disk.used - database.sizeBytes - database.walBytes),
  },
  disk_fs_used_wal: {
    format: 'bytes',
    read: ({ database }) => database?.walBytes,
  },
  pg_database_size: {
    format: 'bytes',
    read: ({ database }) => database?.sizeBytes,
  },
  disk_io_consumption: {
    format: '%',
    read: ({ diskIo }) => diskIo?.busyPercent,
  },
  pg_stat_database_num_backends: {
    format: '',
    read: ({ database }) => database?.connections,
  },
}

function pickRange(startDate: unknown, endDate: unknown): MetricRange {
  const hours = (Date.parse(String(endDate)) - Date.parse(String(startDate))) / (60 * 60 * 1000)
  const ranges = Object.keys(METRIC_RANGES) as MetricRange[]
  // A little slack, so that "the last hour" plus a few seconds is still an hour
  return ranges.find((range) => hours <= METRIC_RANGES[range].hours * 1.05) ?? '7d'
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({
      data: null,
      error: { message: `Method ${req.method} Not Allowed` },
    })
  }

  const requested = [req.query.attributes ?? req.query['attributes[]'] ?? []]
    .flat()
    .flatMap((value) => value.split(','))
  const { points } = await getMetrics(
    pickRange(req.query.startDate, req.query.endDate),
    ownStackRef()
  )

  // Attributes that Socket does not measure are left out, which the charts show as "no data"
  const series: Record<string, unknown> = {}
  for (const name of requested) {
    const attribute = ATTRIBUTES[name]
    if (!attribute) continue
    const values = points.map(attribute.read).filter((value) => value !== undefined)
    if (values.length === 0) continue
    const total = values.reduce((sum, value) => sum + value, 0)
    series[name] = {
      format: attribute.format,
      total,
      totalAverage: total / values.length,
      yAxisLimit: attribute.format === '%' ? 100 : Math.max(...values),
    }
  }

  return res.status(200).json({
    data: points.map((point) => ({
      period_start: point.at,
      values: Object.fromEntries(
        Object.keys(series).map((name) => [name, ATTRIBUTES[name].read(point)?.toString()])
      ),
    })),
    series,
  })
}

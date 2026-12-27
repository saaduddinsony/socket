import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { executeQuery } from '@/lib/api/self-hosted/query'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET'])
    return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
  }

  const { data, error } = await executeQuery<{
    name: string
    files: number
    bytes: string
  }>({
    query: `
      -- Old versions of files and deletion entries take room, but they are not files.
      -- Read through to_jsonb: a project's older Storage service has no such columns.
      SELECT b.name,
        count(o.id) FILTER (
          WHERE to_jsonb(o)->>'archived_at' IS NULL
            AND coalesce(to_jsonb(o)->>'is_delete_marker', 'false') = 'false'
        )::int AS files,
        coalesce(sum((o.metadata->>'size')::bigint), 0)::text AS bytes
      FROM storage.buckets b
      LEFT JOIN storage.objects o ON o.bucket_id = b.id
      GROUP BY b.id, b.name
      ORDER BY coalesce(sum((o.metadata->>'size')::bigint), 0) DESC, b.name`,
  })

  if (error) {
    return res.status(500).json({
      error: {
        message: `Could not read the Storage tables: ${error.message}`,
      },
    })
  }
  return res.status(200).json({
    buckets: data!.map((bucket) => ({
      ...bucket,
      bytes: Number(bucket.bytes),
    })),
  })
}

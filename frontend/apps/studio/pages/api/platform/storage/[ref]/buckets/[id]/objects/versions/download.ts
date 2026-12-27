import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { openVersion } from '@/lib/api/self-hosted/storage-versions'
import { requiredText, versionsRoute } from '@/lib/api/self-hosted/storage-versions-route'

export const config = { api: { responseLimit: false } }

/**
 * One copy of a file, always as a download. It comes from the dashboard's own address, so
 * the browser must never open it as a page: no content type of the file's own, no sniffing.
 */
export default versionsRoute({
  GET: async (req, res, bucket) => {
    const path = requiredText(req.query.path, 'path')
    const file = await openVersion(bucket, path, requiredText(req.query.versionId, 'versionId'))
    const name = path.split('/').pop() || 'file'
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.setHeader('Cache-Control', 'no-store')
    const length = file.headers.get('content-length')
    if (length && !file.headers.get('content-encoding')) res.setHeader('Content-Length', length)
    res.status(200)
    if (!file.body) {
      res.end()
      return
    }
    // A browser that goes away ends the pipeline: nobody is left to tell
    await pipeline(
      Readable.fromWeb(file.body as any),
      res as unknown as NodeJS.WritableStream
    ).catch(() => {})
  },
})

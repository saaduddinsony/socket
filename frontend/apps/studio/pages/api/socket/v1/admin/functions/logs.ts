import { contractRoute } from '@/lib/api/self-hosted/contract/caller'
import { appendLogs } from '@/lib/api/self-hosted/functions/store'
import { cleanLogLines } from '@/lib/api/self-hosted/functions/validate'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export const config = { api: { bodyParser: { sizeLimit: '8mb' } } }

/** POST /socket/v1/admin/functions/logs: log lines from the project's functions service */
export default contractRoute({ needs: 'service', methods: ['POST'] }, async (req, res) => {
  const stored = await appendLogs(currentStack().ref, cleanLogLines(req.body?.lines))
  res.status(200).json({ stored })
})

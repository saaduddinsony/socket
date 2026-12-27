import { pipelinesRoute } from '@/lib/api/self-hosted/pipelines-handler'
import { startOver } from '@/lib/api/self-hosted/pipelines/pipelines'

export default pipelinesRoute({ POST: (req, ref) => startOver(ref, req.query.id) })

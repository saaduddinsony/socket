import { pipelinesRoute } from '@/lib/api/self-hosted/pipelines-handler'
import { testConfig } from '@/lib/api/self-hosted/pipelines/pipelines'

export default pipelinesRoute({ POST: (req, ref) => testConfig(ref, req.body) })

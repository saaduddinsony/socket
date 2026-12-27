import { pipelinesRoute } from '@/lib/api/self-hosted/pipelines-handler'
import { createPipeline, listPipelines } from '@/lib/api/self-hosted/pipelines/pipelines'

export default pipelinesRoute({
  GET: (_, ref) => listPipelines(ref),
  POST: (req, ref) => createPipeline(ref, req.body),
})

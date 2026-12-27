import { pipelinesRoute } from '@/lib/api/self-hosted/pipelines-handler'
import {
  deletePipeline,
  getPipeline,
  updatePipeline,
} from '@/lib/api/self-hosted/pipelines/pipelines'

export default pipelinesRoute({
  GET: (req, ref) => getPipeline(ref, req.query.id),
  PATCH: (req, ref) => updatePipeline(ref, req.query.id, req.body),
  DELETE: (req, ref) => deletePipeline(ref, req.query.id),
})

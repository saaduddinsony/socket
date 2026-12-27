import { pipelinesRoute } from '@/lib/api/self-hosted/pipelines-handler'
import { getSourceTables } from '@/lib/api/self-hosted/pipelines/pipelines'

export default pipelinesRoute({ GET: (_, ref) => getSourceTables(ref) })

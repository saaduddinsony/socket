import { runCell } from '@/lib/api/self-hosted/notebooks'
import { notebooksRoute } from '@/lib/api/self-hosted/notebooks-handler'

// A cell can hold rows typed in by hand, and an answer of 1000 rows can be large
export const config = {
  api: { bodyParser: { sizeLimit: '2mb' }, responseLimit: false },
}

export default notebooksRoute({
  POST: (req) => runCell(req.body?.sql, req.body?.allow_changes === true),
})

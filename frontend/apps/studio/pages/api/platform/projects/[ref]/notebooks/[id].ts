import {
  deleteNotebook,
  getNotebook,
  parseNotebookInput,
  updateNotebook,
} from '@/lib/api/self-hosted/notebooks'
import { notebooksRoute } from '@/lib/api/self-hosted/notebooks-handler'

export const config = { api: { bodyParser: { sizeLimit: '2mb' } } }

export default notebooksRoute({
  GET: (req, ref) => getNotebook(ref, req.query.id),
  PATCH: async (req, ref) =>
    updateNotebook(ref, req.query.id, parseNotebookInput(req.body), req.body?.version),
  DELETE: (req, ref) => deleteNotebook(ref, req.query.id),
})

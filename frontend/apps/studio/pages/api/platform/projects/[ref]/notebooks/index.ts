import { createNotebook, listNotebooks, parseNotebookInput } from '@/lib/api/self-hosted/notebooks'
import { notebooksRoute } from '@/lib/api/self-hosted/notebooks-handler'

export const config = { api: { bodyParser: { sizeLimit: '2mb' } } }

export default notebooksRoute({
  GET: (_, ref) => listNotebooks(ref),
  POST: async (req, ref) => createNotebook(ref, parseNotebookInput(req.body)),
})

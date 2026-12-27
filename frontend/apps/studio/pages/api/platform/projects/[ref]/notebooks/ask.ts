import { NotebookError } from '@/lib/api/self-hosted/notebooks'
import { askForCells } from '@/lib/api/self-hosted/notebooks-ask'
import { notebooksRoute } from '@/lib/api/self-hosted/notebooks-handler'

export const config = {
  api: { bodyParser: { sizeLimit: '2mb' } },
}
export const maxDuration = 60

export default notebooksRoute({
  GET: async () => ({ available: !!process.env.OPENAI_API_KEY }),
  POST: (req) => {
    if (!req.body) throw new NotebookError(400, 'Type a question first')
    return askForCells(req.body)
  },
})

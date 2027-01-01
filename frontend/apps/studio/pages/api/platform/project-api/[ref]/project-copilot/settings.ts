import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { CopilotError } from '@/lib/api/self-hosted/copilot/copilot-error'
import { failureOf, refuseMethod, sendFailure } from '@/lib/api/self-hosted/copilot/http'
import { getModels, type Models } from '@/lib/api/self-hosted/copilot/model'
import { getSettings, saveSettings } from '@/lib/api/self-hosted/copilot/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

/** Which model answers, and whether it may read rows. Changing it is for administrators. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { ref } = currentStack()
  try {
    if (req.method === 'GET') {
      const { model, read_rows } = await getSettings(ref)
      let known: Models = { models: [], auto: null }
      let problem: { code: string; message: string } | null = null
      try {
        known = await getModels()
      } catch (error) {
        const { code, message } = failureOf(error)
        problem = { code, message }
      }
      return res.status(200).json({ model, read_rows, ...known, problem })
    }
    if (req.method === 'PATCH') {
      const { model, read_rows } = req.body ?? {}
      if (read_rows !== undefined && typeof read_rows !== 'boolean') {
        throw new CopilotError(400, 'refused', 'read_rows must be true or false')
      }
      if (model !== undefined && model !== 'auto') {
        const { models } = await getModels()
        if (!models.some(({ id }) => id === model)) {
          throw new CopilotError(400, 'refused', 'This model is not in the list')
        }
      }
      const saved = await saveSettings(ref, { model, read_rows })
      return res.status(200).json({ model: saved.model, read_rows: saved.read_rows })
    }
    return refuseMethod(req, res, ['GET', 'PATCH'])
  } catch (error) {
    return sendFailure(res, error)
  }
}

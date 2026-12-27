import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { CopilotError } from '@/lib/api/self-hosted/copilot/copilot-error'
import { refuseMethod, sendFailure } from '@/lib/api/self-hosted/copilot/http'
import { listColumns } from '@/lib/api/self-hosted/copilot/read-scope'
import { getSettings, keepColumn, releaseColumn } from '@/lib/api/self-hosted/copilot/store'
import { currentStack } from '@/lib/api/self-hosted/project-stack'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 63 && !value.includes('\0')

/** Which columns are kept from Project Copilot. Adding and removing is for administrators. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { ref } = currentStack()
  const list = async () => listColumns((await getSettings(ref)).kept_columns)
  try {
    if (req.method === 'GET') return res.status(200).json(await list())
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      return refuseMethod(req, res, ['GET', 'POST', 'DELETE'])
    }

    const { schema, table, column } = req.body ?? {}
    if (![schema, table, column].every(isName)) {
      throw new CopilotError(400, 'refused', 'Name the schema, the table and the column')
    }
    if (req.method === 'DELETE') {
      await releaseColumn(ref, { schema, table, column })
      return res.status(200).json(await list())
    }
    // One that is not there would stop Copilot from reading any row
    const { tables } = await list()
    const found = tables
      .find((candidate) => candidate.schema === schema && candidate.name === table)
      ?.columns.some(({ name }) => name === column)
    if (!found) throw new CopilotError(404, 'refused', 'This column does not exist')
    await keepColumn(ref, { schema, table, column })
    return res.status(200).json(await list())
  } catch (error) {
    return sendFailure(res, error)
  }
}

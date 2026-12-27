import { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { createApiKey, listApiKeyRows, viewOfRow } from '@/lib/api/self-hosted/api-keys'
import { keyProjectRef, tellGateway } from '@/lib/api/self-hosted/api-keys-routes'
import { getSocketProjectByRef } from '@/lib/api/self-hosted/metadata'
import { currentStack } from '@/lib/api/self-hosted/project-stack'
import { methodNotAllowed, sendSettingsError } from '@/lib/api/self-hosted/settings-response'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    switch (req.method) {
      case 'GET':
        return await handleGetAll(req, res)
      case 'POST':
        return await handlePost(req, res)
      default:
        return methodNotAllowed(res, req.method, ['GET', 'POST'])
    }
  } catch (error) {
    return sendSettingsError(res, error)
  }
}

/** The project's first two keys. They are signed tokens, so they have no id or hash. */
function firstKeys(anonKey: string, serviceKey: string) {
  return [
    {
      name: 'anon',
      api_key: anonKey,
      id: 'anon',
      type: 'legacy',
      hash: '',
      prefix: '',
      description: 'Legacy anon API key',
    },
    {
      name: 'service_role',
      api_key: serviceKey,
      id: 'service_role',
      type: 'legacy',
      hash: '',
      prefix: '',
      description: 'Legacy service_role API key',
    },
  ]
}

const handleGetAll = async (req: NextApiRequest, res: NextApiResponse) => {
  const { ref } = req.query
  const projectRef = typeof ref === 'string' ? ref : ref?.[0]
  const reveal = req.query.reveal === 'true'

  // A project that shares the default project's API shows that project's first keys,
  // as before, and has no keys of its own to list.
  const ownKeys = projectRef === 'default' || currentStack().kind === 'stack'
  const rows = ownKeys && projectRef ? await listApiKeyRows(projectRef) : []

  let anonKey = currentStack().anonKey ?? ''
  let serviceKey = currentStack().serviceKey ?? ''
  if (projectRef && projectRef !== 'default') {
    try {
      const project = await getSocketProjectByRef(projectRef)
      if (project?.anon_key) anonKey = project.anon_key
      if (project?.service_role_key) serviceKey = project.service_role_key
    } catch {
      // The default project's keys stand in
    }
  }

  return res
    .status(200)
    .json([...firstKeys(anonKey, serviceKey), ...rows.map((row) => viewOfRow(row, reveal))])
}

const handlePost = async (req: NextApiRequest, res: NextApiResponse) => {
  const projectRef = keyProjectRef(req)
  const row = await createApiKey(projectRef, req.body ?? {})
  await tellGateway('The key was made')
  // The one answer that always carries the whole key
  return res.status(201).json(viewOfRow(row, true))
}

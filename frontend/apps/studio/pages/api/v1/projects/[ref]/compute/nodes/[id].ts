import { NextApiRequest, NextApiResponse } from 'next'
import apiWrapper from '@/lib/api/apiWrapper'
import { deleteSocketComputeNode } from '@/lib/api/self-hosted/metadata'

export default (req: NextApiRequest, res: NextApiResponse) => apiWrapper(req, res, handler)

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { id, ref } = req.query
  const nodeId = parseInt(Array.isArray(id) ? id[0] : id || '', 10)

  if (isNaN(nodeId)) {
    return res.status(400).json({ error: { message: 'Invalid node ID' } })
  }

  if (req.method === 'DELETE') {
    try {
      if (!(await deleteSocketComputeNode(ref as string, nodeId))) {
        return res.status(404).json({ error: { message: 'Compute node not found' } })
      }
      return res.status(200).json({ success: true, message: 'Compute node disconnected' })
    } catch (err: any) {
      return res.status(500).json({ error: { message: err.message || 'Failed to delete node' } })
    }
  }

  res.setHeader('Allow', ['DELETE'])
  return res.status(405).json({ error: { message: `Method ${req.method} Not Allowed` } })
}

import type { NextApiRequest, NextApiResponse } from 'next'

import { handleOperator } from '@/lib/api/self-hosted/operator/api'

export default (req: NextApiRequest, res: NextApiResponse) => handleOperator(req, res)

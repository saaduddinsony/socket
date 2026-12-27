import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '@/lib/api/apiWrapper'
import { handleCustomDomain } from '@/lib/api/self-hosted/custom-domains/handler'

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handleCustomDomain)

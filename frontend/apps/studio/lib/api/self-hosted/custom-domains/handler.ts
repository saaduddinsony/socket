// The addresses behind the custom domain section of a project's settings:
//
//   GET    …/custom-domain            the domain, what to do next, and how this server does it
//   POST   …/custom-domain            { hostname, proxied }
//   DELETE …/custom-domain
//   POST   …/custom-domain/check      look again now; { proxied } changes that setting
//   POST   …/custom-domain/activate   make it the address of the project

import type { NextApiRequest, NextApiResponse } from 'next'

import { ProvisionerError } from '../project-stack'
import {
  activateCustomDomain,
  addCustomDomain,
  CustomDomainError,
  getCustomDomainInfo,
  recheckCustomDomain,
  removeCustomDomain,
} from '.'

export async function handleCustomDomain(req: NextApiRequest, res: NextApiResponse) {
  const ref = req.query.ref as string
  const path = ([] as string[]).concat(req.query.path ?? []).join('/')
  const fail = (status: number, message: string) =>
    res.status(status).json({ message, error: { message } })

  try {
    switch (`${req.method} ${path}`.trim()) {
      case 'GET':
        break
      case 'POST':
        await addCustomDomain(ref, req.body ?? {})
        break
      case 'DELETE':
        await removeCustomDomain(ref)
        break
      case 'POST check':
        await recheckCustomDomain(ref, req.body ?? {})
        break
      case 'POST activate':
        await activateCustomDomain(ref)
        break
      default:
        return ['', 'check', 'activate'].includes(path)
          ? fail(405, `Method ${req.method} Not Allowed`)
          : fail(404, 'Not found')
    }
    return res.status(200).json(await getCustomDomainInfo(ref))
  } catch (error: any) {
    const status =
      error instanceof CustomDomainError || error instanceof ProvisionerError ? error.status : 500
    return fail(status, error?.message || 'The domain could not be changed')
  }
}

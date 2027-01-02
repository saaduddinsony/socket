import type { NextApiRequest, NextApiResponse } from 'next'

import { BRAND_IMAGES, type BrandImage, brandScript, loadBrandImage, OWN_IMAGES } from '@/lib/api/self-hosted/brand'
import { BASE_PATH } from '@/lib/constants'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).setHeader('Allow', ['GET']).end()
  const file = String(req.query.file)
  if (file === 'brand.js') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache')
    return res.status(200).send(brandScript())
  }
  if (!Object.hasOwn(BRAND_IMAGES, file)) return res.status(404).end()
  const image = await loadBrandImage(file as BrandImage)
  if (!image) return res.redirect(307, `${BASE_PATH}${OWN_IMAGES[file as BrandImage]}`)
  res.setHeader('Content-Type', image.type)
  res.setHeader('Cache-Control', 'public, max-age=3600')
  // An SVG can hold scripts. As an image they never run, and opened by itself this stops them.
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
  res.setHeader('X-Content-Type-Options', 'nosniff')
  return res.status(200).send(image.bytes)
}

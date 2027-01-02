// The name, logo and icon of whoever runs this server, and one link to a page of theirs.
// Everything comes from the environment, so it works wherever Socket is deployed.

export type Brand = {
  name: string | null
  /** An entry in the account menu */
  link: { name: string; url: string } | null
}

const env: NodeJS.ProcessEnv = process.env

const webAddress = (value: string | undefined): string | null => {
  try {
    const url = new URL((value ?? '').trim())
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null
  } catch {
    return null
  }
}

export function readBrand(): Brand {
  const url = webAddress(env.SOCKET_BRAND_LINK_URL)
  return {
    name: env.SOCKET_BRAND_NAME?.trim().slice(0, 60) || null,
    link: url ? { name: env.SOCKET_BRAND_LINK_NAME?.trim().slice(0, 40) || 'Account', url } : null,
  }
}

export const BRAND_IMAGES = {
  // The logo for dark pages is the light one
  'logo-light': () => webAddress(env.SOCKET_BRAND_LOGO_DARK) ?? webAddress(env.SOCKET_BRAND_LOGO),
  'logo-dark': () => webAddress(env.SOCKET_BRAND_LOGO),
  icon: () => webAddress(env.SOCKET_BRAND_ICON),
} as const
export type BrandImage = keyof typeof BRAND_IMAGES

/** What Socket's own file is shown when theirs does not come. None of these is replaced below. */
export const OWN_IMAGES: Record<BrandImage, string> = {
  'logo-light': '/img/socket-logo.svg',
  'logo-dark': '/img/socket-logo.svg',
  icon: '/favicon/favicon-128.png',
}

/** Which of their images goes in place of a file of Socket's, if they have one. */
export function brandImageFor(pathname: string): BrandImage | null {
  const image: BrandImage | null =
    pathname === '/img/socket-light-logo.svg'
      ? 'logo-light'
      : pathname === '/img/socket-dark-logo.svg'
        ? 'logo-dark'
        : /^\/(favicon\/(?!favicon-128\.png$)[^/]+|favicon\.ico)$/.test(pathname)
          ? 'icon'
          : null
  return image && BRAND_IMAGES[image]() ? image : null
}

/** A script, because most pages are built ahead and know nothing of this server. */
export const brandScript = (brand = readBrand()) =>
  `window.__SOCKET_BRAND__=${JSON.stringify(brand).replace(/</g, '\\u003c')}`

const LARGEST = 1024 * 1024
const KEEP = 60 * 60 * 1000
const images = new Map<string, { type: string; bytes: Buffer; at: number }>()

/** Fetched by the server and kept for an hour, so that browsers ask nobody else. */
export async function loadBrandImage(image: BrandImage): Promise<{ type: string; bytes: Buffer } | null> {
  const url = BRAND_IMAGES[image]()
  if (!url) return null
  const kept = images.get(url)
  if (kept && Date.now() - kept.at < KEEP) return kept
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim()
    if (!response.ok || !/^image\/[a-z0-9.+-]+$/.test(type)) throw new Error(`it answered ${response.status} ${type}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > LARGEST) throw new Error('it is larger than 1 MB')
    images.set(url, { type, bytes, at: Date.now() })
    return { type, bytes }
  } catch (error: any) {
    console.error(`The image for ${image} could not be loaded: ${error.message}`)
    return kept ?? null
  }
}

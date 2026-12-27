import { currentStack } from './project-stack'

/**
 * Company SSO (SAML) identity providers of a project. They live in the project's Auth
 * service; these functions are the dashboard's way to its admin API, which only the
 * service key may call.
 */
export type SsoProvider = {
  id: string
  domains: string[]
  entityId: string
  metadataUrl: string | null
  createdAt: string
}

/** A problem with the request that its sender can solve. The message is shown as is. */
export class SsoProviderError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
  }
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Metadata files are a few kilobytes. Anything far larger is not one. */
const MAX_METADATA_LENGTH = 512 * 1024

/** A provider as the Auth service describes it */
type AuthRow = {
  id: string
  created_at: string
  domains?: { domain: string }[]
  saml?: { entity_id?: string; metadata_url?: string | null }
}
type AuthAnswer = AuthRow & {
  items?: AuthRow[]
  msg?: string
  message?: string
  error_description?: string
}

async function callAuth(path: string, init: RequestInit = {}): Promise<AuthAnswer | null> {
  const stack = currentStack()
  const response = await fetch(`${stack.apiUrl}/auth/v1/admin/sso/providers${path}`, {
    ...init,
    headers: {
      apikey: stack.serviceKey,
      Authorization: `Bearer ${stack.serviceKey}`,
      'Content-Type': 'application/json',
    },
  })
  const text = await response.text()
  let body: AuthAnswer | null = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // An answer that is not JSON comes from an Auth service without SSO
  }
  if (!response.ok) {
    if (response.status === 404 && !body) {
      throw new SsoProviderError('Company SSO is turned off. Turn it on first.', 409)
    }
    const message = body?.msg ?? body?.message ?? body?.error_description
    throw new SsoProviderError(
      message ? `The Auth service refused: ${message}` : 'The Auth service could not do that',
      response.status >= 500 ? 502 : 400
    )
  }
  return body
}

function toProvider(row: AuthRow): SsoProvider {
  return {
    id: row.id,
    domains: (row.domains ?? []).map((item) => item.domain),
    entityId: row.saml?.entity_id ?? '',
    metadataUrl: row.saml?.metadata_url ?? null,
    createdAt: row.created_at,
  }
}

export function parseDomains(value: unknown): string[] {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)
  const domains = [
    ...new Set(list.map((item) => String(item).trim().toLowerCase()).filter(Boolean)),
  ]
  const wrong = domains.find((domain) => !DOMAIN.test(domain))
  if (wrong) throw new SsoProviderError(`"${wrong}" is not a domain, such as example.com`)
  return domains
}

export async function listSsoProviders(): Promise<SsoProvider[]> {
  const body = await callAuth('')
  return (body?.items ?? []).map(toProvider)
}

export async function createSsoProvider(input: {
  metadataUrl?: unknown
  metadataXml?: unknown
  domains?: unknown
}): Promise<SsoProvider> {
  const metadataUrl = typeof input.metadataUrl === 'string' ? input.metadataUrl.trim() : ''
  const metadataXml = typeof input.metadataXml === 'string' ? input.metadataXml.trim() : ''
  if (!metadataUrl === !metadataXml) {
    throw new SsoProviderError(
      'Give the metadata address of the identity provider, or its metadata file'
    )
  }
  if (metadataUrl && (!URL.canParse(metadataUrl) || new URL(metadataUrl).protocol !== 'https:')) {
    throw new SsoProviderError('The metadata address must start with https://')
  }
  if (metadataXml.length > MAX_METADATA_LENGTH) {
    throw new SsoProviderError('That file is too large to be identity provider metadata')
  }
  const domains = parseDomains(input.domains)
  const body = await callAuth('', {
    method: 'POST',
    body: JSON.stringify({
      type: 'saml',
      ...(metadataUrl ? { metadata_url: metadataUrl } : { metadata_xml: metadataXml }),
      domains,
    }),
  })
  if (!body) throw new SsoProviderError('The Auth service gave no answer', 502)
  return toProvider(body)
}

export async function deleteSsoProvider(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new SsoProviderError('Unknown provider', 404)
  await callAuth(`/${id}`, { method: 'DELETE' })
}

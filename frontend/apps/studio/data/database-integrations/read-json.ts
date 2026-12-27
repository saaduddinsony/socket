import { fetchHandler } from '@/data/fetchers'

/** An answer of Socket's own integration routes, or an error with the message they give. */
export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchHandler(
    url,
    init?.body ? { headers: { 'Content-Type': 'application/json' }, ...init } : init
  )
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const message =
      body?.message ?? body?.error?.message ?? `The server answered with ${response.status}`
    throw Object.assign(new Error(message), { status: response.status, body })
  }
  return body as T
}

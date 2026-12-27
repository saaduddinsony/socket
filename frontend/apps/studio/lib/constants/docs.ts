import { SOCKET_URL } from './index'

/** The front page of the documentation: Socket's own, unless the build names another one. */
export function getDocsLandingUrl(): string {
  return process.env.NEXT_PUBLIC_DOCS_URL || SOCKET_URL
}

/**
 * Where to send someone after signing in to a self-hosted dashboard. Only paths on this dashboard
 * are accepted, so a crafted sign-in link cannot forward to another site.
 */
export function safeReturnTo(value: unknown): string {
  const path = Array.isArray(value) ? value[0] : value
  if (typeof path !== 'string') return '/'
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return '/'
  if (/^\/(sign-in|logout)(\/|\?|$)/.test(path)) return '/'
  return path
}

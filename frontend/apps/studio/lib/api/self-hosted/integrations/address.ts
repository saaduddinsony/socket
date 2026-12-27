/** Why `who` could never reach this address from the internet. Undefined when it may work. */
export function addressProblem(url: string, who: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'This server does not know its own public address (API_EXTERNAL_URL in .env).'
  }
  const host = parsed.hostname
  const inside =
    host === 'localhost' ||
    !host.includes('.') ||
    /\.(local|internal|localhost|test)$/.test(host) ||
    /^(127|10|0)\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('[')
  if (inside) return `${who} cannot reach ${host} from the internet.`
  if (parsed.protocol !== 'https:') {
    return `${who} needs an address that starts with https://. Give the server a domain with a certificate first.`
  }
  return undefined
}

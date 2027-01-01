// Database webhooks that may hold a key. A webhook is a trigger, and its address and headers stand
// in the schema of the project. So they leave with a bundle, and whoever exports one is told where
// to look. Only names are given, never what a header or an address holds.

export type MayHoldKey = {
  schema: string
  table: string
  trigger: string
  /** The headers it sends, without Content-Type */
  headers: string[]
  /** Its address or its parameters hold more than a place */
  address: boolean
}

/** What a trigger hands to its function, as Postgres keeps it: texts that each end in a zero byte */
export const argumentsOf = (hex: string) =>
  Buffer.from(hex, 'hex').toString('utf8').split('\0').slice(0, -1)

const names = (json: string | undefined): string[] => {
  try {
    const value = JSON.parse(json || '{}')
    if (value && typeof value === 'object') return Object.keys(value)
  } catch {
    // Said below
  }
  return ['?']
}

/** The arguments of supabase_functions.http_request: address, method, headers, parameters, timeout */
export function mayHoldKey([address = '', , headers, parameters]: string[]): Pick<
  MayHoldKey,
  'headers' | 'address'
> | null {
  const sent = names(headers).filter((name) => name.toLowerCase() !== 'content-type')
  const more = /[?@]/.test(address) || names(parameters).length > 0
  return sent.length > 0 || more ? { headers: sent, address: more } : null
}

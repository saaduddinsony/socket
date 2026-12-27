// Passwords and keys of destinations are kept encrypted, so that a backup of the
// database does not hold them in the open. The key is the one this install already uses
// for connection strings (PG_META_CRYPTO_KEY), which is in .env and never in the database.

import crypto from 'node:crypto'

import { ENCRYPTION_KEY } from '../constants'

const key = (secret: string) => crypto.scryptSync(secret, 'socket-pipelines', 32)

let cached: { secret: string; key: Buffer } | undefined
function derivedKey(secret: string) {
  if (cached?.secret !== secret) cached = { secret, key: key(secret) }
  return cached.key
}

export type Secrets = Record<string, string>

export function sealSecrets(secrets: Secrets, secret = ENCRYPTION_KEY): string {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey(secret), nonce)
  const body = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
  return ['v1', nonce, cipher.getAuthTag(), body]
    .map((part) => (typeof part === 'string' ? part : part.toString('base64')))
    .join('.')
}

/** null when the key of this install is not the one the secrets were kept with */
export function openSecrets(sealed: string, secret = ENCRYPTION_KEY): Secrets | null {
  const [version, nonce, tag, body] = sealed.split('.')
  if (version !== 'v1' || !nonce || !tag || !body) return null
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      derivedKey(secret),
      Buffer.from(nonce, 'base64')
    )
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    const text = Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()])
    return JSON.parse(text.toString('utf8'))
  } catch {
    return null
  }
}

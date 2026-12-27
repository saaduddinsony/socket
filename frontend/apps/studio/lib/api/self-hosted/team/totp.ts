/**
 * Codes from an authenticator app (RFC 6238: SHA-1, 6 digits, 30 seconds), and the one-time
 * recovery codes that stand in for the app when the phone is lost.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const TOTP_PERIOD_SECONDS = 30
export const TOTP_DIGITS = 6

export function base32Encode(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31]
  return output
}

export function base32Decode(text: string): Buffer {
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const char of text.toUpperCase().replace(/[\s=-]/g, '')) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) throw new Error('Not a base32 secret')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = digest[digest.length - 1] & 15
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** TOTP_DIGITS
  return String(number).padStart(TOTP_DIGITS, '0')
}

export const totpStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_PERIOD_SECONDS)

/**
 * The time step a code belongs to, or null when it is wrong. The step before and after the
 * current one are accepted, for clocks that are a little off. `afterStep` is the step of the
 * last code that was used: the same code, or an older one, is not accepted twice.
 */
export function matchTotp(
  secret: string,
  code: unknown,
  now = Date.now(),
  afterStep: number | null = null
): number | null {
  if (typeof code !== 'string') return null
  const typed = code.replace(/\s/g, '')
  if (!/^\d{6}$/.test(typed)) return null

  const current = totpStep(now)
  let matched: number | null = null
  for (const step of [current - 1, current, current + 1]) {
    const expected = Buffer.from(totpCode(secret, step))
    if (timingSafeEqual(expected, Buffer.from(typed)) && matched === null) matched = step
  }
  if (matched === null) return null
  if (afterStep !== null && matched <= afterStep) return null
  return matched
}

/** What an authenticator app reads from the QR code. */
export function totpUri(secret: string, account: string, issuer = 'Socket'): string {
  const label = encodeURIComponent(`${issuer}:${account}`)
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`
}

export const RECOVERY_CODE_COUNT = 10

/** Ten codes such as `k7fq-m2xd-9rtp`, shown once. Only their hashes are stored. */
export function newRecoveryCodes(): string[] {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const bytes = randomBytes(12)
    const chars = [...bytes].map((byte) => letters[byte % letters.length])
    return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12)]
      .map((part) => part.join(''))
      .join('-')
  })
}

export const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '')

export function hashRecoveryCode(code: string): string {
  return createHash('sha256')
    .update(`socket-recovery:${normalizeRecoveryCode(code)}`)
    .digest('hex')
}

export const looksLikeRecoveryCode = (code: unknown): code is string =>
  typeof code === 'string' && normalizeRecoveryCode(code).length === 12 && /[a-z]/i.test(code)

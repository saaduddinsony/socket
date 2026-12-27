import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

import { MAX_PASSWORD_LENGTH } from './password-rules'

export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, passwordProblem } from './password-rules'

// scrypt with N = 2^15: about 60 ms and 32 MB per check on a small server
const COST = 15
const BLOCK_SIZE = 8
const KEY_LENGTH = 32

function derive(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      KEY_LENGTH,
      { N: 2 ** cost, r: BLOCK_SIZE, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key))
    )
  })
}

/** A password in the form it is stored in: `scrypt$<cost>$<salt>$<key>`. Never the password. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, COST)
  return `scrypt$${COST}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

export async function verifyPassword(
  password: unknown,
  stored: string | null | undefined
): Promise<boolean> {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return false

  const [scheme, cost, salt, key] = (stored ?? '').split('$')
  const costNumber = Number(cost)
  if (scheme !== 'scrypt' || !salt || !key || !(costNumber >= 10 && costNumber <= 20)) {
    // Spend the same time for an account that has no password, so it cannot be told apart
    await derive(typeof password === 'string' ? password : '', Buffer.alloc(16), COST)
    return false
  }

  const expected = Buffer.from(key, 'base64url')
  const actual = await derive(password, Buffer.from(salt, 'base64url'), costNumber)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

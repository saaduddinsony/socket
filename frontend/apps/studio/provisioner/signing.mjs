// The signing keys of a project whose first secret was replaced, as Studio sends them.
// lib/api/self-hosted/signing explains the steps. Pure.
//
// The secrets a project was made with stay in its containers (`secrets`): they are how a
// project is found again when Studio's own record is lost. What is in here wins over them.

// The first project's secret comes from .env, where people may have typed any text
const SECRET = /^[!-&(-~]{16,512}$/
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

const text = (value, pattern, what) => {
  if (typeof value !== 'string' || value.length > 2048 || !pattern.test(value)) {
    throw new Error(`${what} is not valid`)
  }
  return value
}
const some = (value, pattern, what) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) {
    throw new Error(`${what} is not valid`)
  }
  return value.map((item) => text(item, pattern, what))
}

const COORDINATE = /^[A-Za-z0-9_-]{43}$/

/** The public keys of the pairs that sign the tokens of people (signing/pairs.ts). */
function checkPublicKeys(input = []) {
  if (!Array.isArray(input) || input.length > 8) {
    throw new Error('The list of public keys is not valid')
  }
  return input.map((key) => ({
    kty: 'EC',
    crv: 'P-256',
    alg: 'ES256',
    use: 'sig',
    kid: text(key?.kid, /^[a-z0-9-]{8,64}$/, 'The name of a key pair'),
    x: text(key?.x, COORDINATE, 'A public key'),
    y: text(key?.y, COORDINATE, 'A public key'),
  }))
}

/**
 * @param {unknown} input  `signingForHelper` in signing/state.ts, or nothing
 * @returns {null | {secret: string, anonKey: string, serviceKey: string, plainSecret: string, acceptedSecrets: string[], acceptedServiceKeys: string[], publicKeys: object[], keys: object[]}}
 */
export function checkSigning(input) {
  if (input === undefined || input === null) return null
  const acceptedSecrets = some(input.acceptedSecrets, SECRET, 'A signing secret')
  if (!Array.isArray(input.keys) || input.keys.length !== acceptedSecrets.length) {
    throw new Error('The list of signing keys is not valid')
  }
  const publicKeys = checkPublicKeys(input.publicKeys)
  const secrets = input.keys.map((key, index) => ({
    kty: 'oct',
    alg: 'HS256',
    use: 'sig',
    kid: text(key?.kid, /^[a-z0-9-]{8,64}$/, 'The name of a signing key'),
    k: Buffer.from(acceptedSecrets[index]).toString('base64url'),
  }))
  return {
    secret: text(input.secret, SECRET, 'The signing secret'),
    plainSecret: text(input.plainSecret, SECRET, 'The signing secret'),
    anonKey: text(input.anonKey, TOKEN, 'The anon key'),
    serviceKey: text(input.serviceKey, TOKEN, 'The service key'),
    acceptedSecrets,
    acceptedServiceKeys: some(input.acceptedServiceKeys, TOKEN, 'The service key'),
    publicKeys,
    keys: [...secrets, ...publicKeys],
  }
}

/** What the Data API checks tokens with: a plain secret, or every accepted key. */
export const dataApiSecret = (signing, secret) =>
  signing ? JSON.stringify({ keys: signing.keys }) : secret

/** The default project's command names a file of its key volume, which no other project has. */
export const DATA_API_COMMAND = ['postgrest']

/** The settings of a project's Data API that hold its signing keys. */
export const dataApiEnv = (signing, secret) => ({
  PGRST_JWT_SECRET: dataApiSecret(signing, secret),
  PGRST_APP_SETTINGS_JWT_SECRET: signing?.secret ?? secret,
})

const listWithout = (items = [], known) => {
  const others = items.filter((item) => item !== known)
  return others.length ? JSON.stringify(others) : ''
}

/** The keys of a project's own services that sign and check tokens themselves. */
export const serviceKeys = (secrets, signing) => ({
  jwtSecret: signing?.secret ?? secrets.jwtSecret,
  anonKey: signing?.anonKey ?? secrets.anonKey,
  serviceKey: signing?.serviceKey ?? secrets.serviceKey,
  // JSON lists, without the one above. Empty unless two secrets are accepted.
  otherSecrets: listWithout(signing?.acceptedSecrets, signing?.secret),
  otherServiceKeys: listWithout(signing?.acceptedServiceKeys, signing?.serviceKey),
  // A JSON list, empty unless the tokens of people are or were signed with a key pair
  publicKeys: signing?.publicKeys.length ? JSON.stringify(signing.publicKeys) : '',
})

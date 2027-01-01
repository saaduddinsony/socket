// Sign-in with a wallet: the signature, the address, the app and the moment all have to be right
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from './harness.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const php = (code, ...given) => execFileSync('php', ['-r', `require '${root}/vendor/autoload.php'; use Socket\\Core\\Support\\Ethereum as E; ${code}`, ...given], { encoding: 'utf8' })
const keccak = (bytes) => Buffer.from(php('echo bin2hex(E::keccak(hex2bin($argv[1])));', bytes.toString('hex')), 'hex')

// ------------------------------------------------------------------ an Ethereum wallet
const P = 2n ** 256n - 2n ** 32n - 977n
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n]
const mod = (a, m) => ((a % m) + m) % m
const inverse = (a, m) => {
  let [r, s, x, y] = [mod(a, m), m, 1n, 0n]
  while (r > 0n) [r, s, x, y] = [s % r, r, y - (s / r) * x, x]
  return mod(y, m)
}
const add = (one, two) => {
  if (!one || !two) return one ?? two
  const same = one[0] === two[0]
  if (same && one[1] !== two[1]) return null
  const slope = mod(same ? 3n * one[0] ** 2n * inverse(2n * one[1], P) : (two[1] - one[1]) * inverse(two[0] - one[0], P), P)
  const x = mod(slope ** 2n - one[0] - two[0], P)
  return [x, mod(slope * (one[0] - x) - one[1], P)]
}
const times = (by, point) => {
  let sum = null
  for (; by > 0n; by >>= 1n, point = add(point, point)) if (by & 1n) sum = add(sum, point)
  return sum
}
const number = (bytes) => BigInt(`0x${bytes.toString('hex')}`)
const hex = (value) => value.toString(16).padStart(64, '0')
const ethereum = () => {
  const key = mod(number(randomBytes(32)), N - 1n) + 1n
  const address = `0x${keccak(Buffer.from(times(key, G).map(hex).join(''), 'hex')).subarray(12).toString('hex')}`
  return {
    address,
    sign: (text) => {
      const body = Buffer.from(text)
      const hash = number(keccak(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${body.length}`), body])))
      const k = mod(number(randomBytes(32)), N - 1n) + 1n
      const [x, y] = times(k, G)
      const s = mod(inverse(k, N) * (hash + mod(x, N) * key), N)
      return `0x${hex(mod(x, N))}${hex(s)}${(27n + (y & 1n)).toString(16)}`
    },
  }
}

// ------------------------------------------------------------------ a Solana wallet
const letters = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const solana = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const bytes = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  let address = ''
  for (let value = number(bytes); value > 0n; value /= 58n) address = letters[Number(value % 58n)] + address
  return { address, bytes, sign: (text) => sign(null, Buffer.from(text), privateKey).toString('base64') }
}

const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString()
const words = (kind, address, { domain = 'app.example.com', uri = `https://${domain}/in`, at = ago(1), statement = 'Come in', chain = kind === 'Solana' ? 'solana:mainnet' : '1', more = [], version = '1' } = {}) =>
  [`${domain} wants you to sign in with your ${kind} account:`, address, '', ...(statement ? [statement, ''] : []), `URI: ${uri}`, `Version: ${version}`, `Chain ID: ${chain}`, 'Nonce: abcdefgh1', `Issued At: ${at}`, ...more].join('\n')

let socket
const enter = (chain, message, signature) => socket.send('POST', '/auth/v1/token?grant_type=web3', { headers: socket.anon, body: { chain, message, signature, gotrue_meta_security: {} } })
const settings = async (body) => {
  const { status, text } = await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })
  assert.equal(status, 200, text)
}
before(async () => {
  socket = await start()
})
after(() => socket.stop())

test('the hash and the signatures are the ones of other programs', () => {
  assert.equal(php("echo bin2hex(E::keccak('abc'));"), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45')
  assert.equal(php("echo E::address('5aaeb6053f3e94c9b9a09f33669435e7ef1beaed');"), '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed')
  // Made with @noble/curves
  for (const [text, signature, address] of [
    ['Hällo 0', 'c40a1104e908755d95d4fb5e4af1a9d421b518a5413bd323db5ff9b664a4032e79f7f95fa8958490be2e7cd3db73ee4d9f582114ddda9e3688cf1cd207f2825b1b', '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf'],
    ['Hällo 1', 'e57529fb3de99579d1453f3fff9baa8a20717fbd7881017f3e18cb740a11d43e2964a6c3c3a6fef664cc08991c5049def93f5023b4c619aff9a5e0b50b44bff61b', '0xd892d06c9ed6ecd54d86fe56e3e31a78253554d6'],
    ['Hällo 2', 'cab70acd4bb8607ad174a5abff6a13e05b9f1cbfa86b1fdb72b45d9aa78fbc7e0a234cfa180b4844e5e9752f0c6351432c150cce93ee6facaf4a33ecffd9cab71c', '0x95acbc315c8e2a09627e3b6dd4c0a98fd260c0b3'],
  ]) {
    assert.equal(php('echo E::signer($argv[1], hex2bin($argv[2]));', text, signature), address)
    assert.notEqual(php('echo E::signer($argv[1], hex2bin($argv[2]));', `${text}.`, signature), address)
  }
})

test('nobody gets in while it is off', async () => {
  const wallet = ethereum()
  const text = words('Ethereum', wallet.address)
  const refused = await enter('ethereum', text, wallet.sign(text))
  assert.deepEqual([refused.status, refused.json.error_code ?? refused.json.code], [422, 'web3_provider_disabled'], refused.text)
  await settings({ EXTERNAL_WEB3_SOLANA_ENABLED: true, DISABLE_SIGNUP: false, SITE_URL: 'https://app.example.com', RATE_LIMIT_WEB3: 0 })
  assert.equal((await enter('ethereum', text, wallet.sign(text))).status, 422)
  assert.equal((await enter('bitcoin', text, wallet.sign(text))).json.error_code, 'web3_unsupported_chain')
  await settings({ EXTERNAL_WEB3_ETHEREUM_ENABLED: true })
})

for (const [chain, kind, make] of [['ethereum', 'Ethereum', ethereum], ['solana', 'Solana', solana]]) {
  describe(kind, () => {
    const wallet = make()
    const come = (change = {}, signed = null) => {
      const text = words(kind, wallet.address, change)
      return enter(chain, text, wallet.sign(signed ?? text))
    }

    test('a wallet opens one account, again and again', async () => {
      const { status, json, text } = await come()
      assert.equal(status, 200, text)
      const { user } = json
      assert.ok(json.access_token && json.refresh_token)
      assert.deepEqual([user.app_metadata.provider, user.email || null, user.identities[0].provider], ['web3', null, 'web3'])
      assert.deepEqual(user.user_metadata.custom_claims, { address: wallet.address, chain, network: chain === 'solana' ? 'solana:mainnet' : '1', domain: 'app.example.com', statement: 'Come in' })
      assert.equal(user.user_metadata.sub, `web3:${chain}:${wallet.address}`)
      assert.equal(JSON.parse(Buffer.from(json.access_token.split('.')[1], 'base64url')).amr[0].method, 'web3')
      const again = await come({ statement: '', chain: chain === 'solana' ? 'solana:devnet' : '10' })
      assert.equal(again.json.user?.id, user.id, again.text)
      const me = await socket.send('GET', '/auth/v1/user', { headers: { ...socket.anon, authorization: `Bearer ${again.json.access_token}` } })
      assert.equal(me.json.id, user.id)
      if (chain === 'ethereum') {
        // Written with other capitals it is the same address
        const other = words(kind, `0x${wallet.address.slice(2).toUpperCase()}`)
        assert.equal((await enter(chain, other, wallet.sign(other))).json.user.id, user.id)
      } else {
        const body = Buffer.from(words(kind, wallet.address))
        const [name, long] = [Buffer.alloc(32), Buffer.alloc(2)]
        name.write('app.example.com')
        long.writeUInt16LE(body.length)
        const ledger = Buffer.concat([Buffer.from([255]), Buffer.from('solana offchain\0'), name, Buffer.from([0, 1]), wallet.bytes, long, body])
        assert.equal((await enter(chain, body.toString(), wallet.sign(ledger))).json.user?.id, user.id)
      }
    })

    test('a signature opens nothing a second time', async () => {
      const text = words(kind, wallet.address, { at: ago(5) })
      const signature = wallet.sign(text)
      assert.equal((await enter(chain, text, signature)).status, 200)
      const second = await enter(chain, text, signature)
      assert.equal(second.status, 400)
      assert.match(second.text, /used already/)
    })

    test('nothing else opens it', async () => {
      const stranger = make()
      const text = words(kind, wallet.address)
      const cases = [
        [await enter(chain, text, stranger.sign(text)), /does not match address/],
        [await come({ statement: 'Come in now' }, text), /does not match address/],
        [await come({ domain: 'evil.example' }), /signed for another app/],
        [await come({ domain: 'evil.example', uri: 'https://app.example.com/' }), /Domain that does not match/],
        [await come({ uri: 'http://app.example.com/in' }), /does not use HTTPS/],
        [await come({ at: ago(700) }), /too long ago/],
        [await come({ at: ago(-700) }), /too far in the future/],
        [await come({ more: [`Expiration Time: ${ago(0.5)}`], at: ago(60) }), /expired|does not/],
        [await come({ more: [`Expiration Time: ${ago(30)}`], at: ago(60) }), /expired/],
        [await come({ more: [`Not Before: ${ago(-60)}`] }), /becomes valid in the future/],
        [await come({ version: '2' }), /version/],
        [await come({ chain: 'mars' }), /Chain ID/],
        [await come({ more: [`Issued At: ${ago(-1)}`] }), /second time/],
        [await come({ more: ['what'] }), /unparsable/],
        [await enter(chain, 'short', wallet.sign('short')), /too short/],
        [await enter(chain, text, 'nonsense'), /signature must be/],
        [await enter(chain, 'x'.repeat(100), wallet.sign('x'.repeat(100))), /at least 6 lines/],
        [await enter(chain, words(kind, 'not an address'), wallet.sign(text)), /address/],
      ]
      // The one about to run out may still be in time by the second
      for (const [at, [{ status, text }, why]] of cases.entries()) if (at !== 7) assert.ok(status === 400 && why.test(text), `${at} ${status} ${text}`)
    })
  })
}

test('no new people when the owner takes none, and not too many tries', async () => {
  await settings({ DISABLE_SIGNUP: true })
  const wallet = solana()
  const text = words('Solana', wallet.address)
  assert.equal((await enter('solana', text, wallet.sign(text))).status, 422)
  // One was counted before the limit was off
  await settings({ DISABLE_SIGNUP: false, RATE_LIMIT_WEB3: 3 })
  const tries = []
  for (let n = 0; n < 3; n++) tries.push((await enter('solana', 'x', 'x')).status)
  assert.deepEqual(tries, [400, 400, 429])
})

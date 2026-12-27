// The few S3 calls Socket's backups need, signed with Signature Version 4.
// Plain Node, no dependencies. Works with any S3-compatible storage: AWS S3,
// Cloudflare R2, Backblaze B2, Wasabi, MinIO, SeaweedFS, Garage and others.

import crypto from 'node:crypto'

const PART = 16 * 1024 * 1024
const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex')

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()

/** RFC 3986 encoding, as S3 signs it. A "/" in an object name stays a "/". */
export function encodePath(text, keepSlash = true) {
  return [...Buffer.from(String(text), 'utf8')]
    .map((byte) => {
      const char = String.fromCharCode(byte)
      if (/[A-Za-z0-9\-._~]/.test(char) || (keepSlash && char === '/')) return char
      return '%' + byte.toString(16).toUpperCase().padStart(2, '0')
    })
    .join('')
}

/**
 * Checks what a person typed for an off-server storage and returns it tidied.
 * Throws with a message that names the field.
 */
export function assertS3Settings(input) {
  const text = (value) => String(value ?? '').trim()
  const endpoint = text(input?.endpoint).replace(/\/+$/, '')
  let url
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error('The endpoint must be an address such as https://s3.eu-central-1.amazonaws.com')
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('The endpoint must be an http or https address without a sign-in or a query')
  }
  const bucket = text(input?.bucket)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,62}$/.test(bucket)) {
    throw new Error('The bucket name has 3 to 63 letters, digits, dots, dashes and underscores')
  }
  const region = text(input?.region) || 'us-east-1'
  if (!/^[A-Za-z0-9-]{1,40}$/.test(region))
    throw new Error('The region has letters, digits and dashes')
  const prefix = text(input?.prefix).replace(/^\/+|\/+$/g, '')
  if (
    prefix &&
    (!/^[A-Za-z0-9._\-/]{1,200}$/.test(prefix) ||
      prefix.split('/').some((part) => /^\.*$/.test(part)))
  ) {
    throw new Error('The folder has letters, digits, dots, dashes, underscores and slashes')
  }
  const accessKeyId = text(input?.accessKeyId)
  const secretAccessKey = text(input?.secretAccessKey)
  if (!accessKeyId || /\s/.test(accessKeyId)) throw new Error('The access key ID is missing')
  if (!secretAccessKey || /\s/.test(secretAccessKey))
    throw new Error('The secret access key is missing')
  return {
    endpoint,
    bucket,
    region,
    prefix,
    accessKeyId,
    secretAccessKey,
    // Addresses of the form https://endpoint/bucket/key work everywhere but need saying so
    pathStyle: input?.pathStyle !== false,
  }
}

/** The headers that sign one request. Exported for the tests. */
export function signRequest({ method, url, headers, payloadHash, settings, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const all = {
    ...headers,
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  const names = Object.keys(all)
    .map((name) => name.toLowerCase())
    .sort()
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), v]))
  const query = [...url.searchParams.entries()]
    .map(([key, value]) => [encodePath(key, false), encodePath(value, false)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
  const canonical = [
    method,
    url.pathname,
    query,
    ...names.map((name) => `${name}:${String(lower[name]).trim()}`),
    '',
    names.join(';'),
    payloadHash,
  ].join('\n')
  const scope = `${day}/${settings.region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const key = ['s3', 'aws4_request'].reduce(
    (current, part) => hmac(current, part),
    hmac(hmac(`AWS4${settings.secretAccessKey}`, day), settings.region)
  )
  const signature = hmac(key, toSign).toString('hex')
  return {
    ...lower,
    authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  }
}

export class S3Error extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const unescapeXml = (text) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&')

const tag = (xml, name) => {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)
  return match ? unescapeXml(match[1]) : null
}

export function createS3(rawSettings, { fetchImpl = fetch } = {}) {
  const settings = assertS3Settings(rawSettings)
  const base = new URL(settings.endpoint)

  const objectUrl = (key, query = {}) => {
    const url = new URL(base)
    if (settings.pathStyle) {
      url.pathname = `${base.pathname.replace(/\/+$/, '')}/${settings.bucket}${key ? '/' + encodePath(key) : ''}`
    } else {
      url.host = `${settings.bucket}.${base.host}`
      url.pathname = `${base.pathname.replace(/\/+$/, '')}/${encodePath(key)}`
    }
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)
    return url
  }
  const fullKey = (key) => (settings.prefix ? `${settings.prefix}/${key}` : key)

  async function request(method, key, { query, body, headers = {}, allow = [], raw = false } = {}) {
    const url = objectUrl(key, query)
    const payloadHash = body ? sha256(body) : EMPTY_HASH
    let lastError
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
      let response
      try {
        response = await fetchImpl(url, {
          method,
          headers: signRequest({ method, url, headers, payloadHash, settings }),
          body,
          signal: AbortSignal.timeout(body && body.length > 1024 * 1024 ? 600_000 : 60_000),
        })
      } catch (error) {
        lastError = new S3Error(
          503,
          `The storage at ${base.host} cannot be reached: ${error.cause?.code || error.cause?.message || error.message}`
        )
        continue
      }
      if (response.ok || allow.includes(response.status)) return raw ? response : readText(response)
      const text = await response.text().catch(() => '')
      const code = tag(text, 'Code')
      const message = tag(text, 'Message')
      lastError = new S3Error(
        response.status,
        `The storage answered ${response.status}${code ? ` ${code}` : ''}${message ? `: ${message}` : ''}`
      )
      // Only what a second try can change is tried again
      if (response.status < 500 && response.status !== 429) break
    }
    throw lastError
  }

  async function readText(response) {
    return { status: response.status, headers: response.headers, text: await response.text() }
  }

  return {
    settings,

    /** Makes the bucket. Only the tests need it: people choose a bucket that exists. */
    async createBucket() {
      await request('PUT', '', { allow: [409] })
    },

    async put(key, body) {
      await request('PUT', fullKey(key), { body: Buffer.from(body) })
    },

    /** The object, or null when there is none. */
    async get(key) {
      const response = await request('GET', fullKey(key), { raw: true, allow: [404] })
      if (response.status === 404) {
        await response.body?.cancel()
        return null
      }
      return Buffer.from(await response.arrayBuffer())
    },

    /** A stream of the object's bytes. */
    async getStream(key) {
      const response = await request('GET', fullKey(key), { raw: true })
      return response.body
    },

    async remove(key) {
      await request('DELETE', fullKey(key), { allow: [404] })
    },

    /** Every object under a folder: name without the configured folder, and size. */
    async list(prefix) {
      const found = []
      let token
      do {
        const query = { 'list-type': '2', prefix: fullKey(prefix), 'max-keys': '1000' }
        if (token) query['continuation-token'] = token
        const { text } = await request('GET', '', { query })
        for (const match of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = tag(match[1], 'Key')
          const strip = settings.prefix ? settings.prefix.length + 1 : 0
          found.push({ key: key.slice(strip), size: Number(tag(match[1], 'Size')) })
        }
        token = tag(text, 'IsTruncated') === 'true' ? tag(text, 'NextContinuationToken') : null
      } while (token)
      return found
    },

    /**
     * Uploads a stream of any length. Small ones go in one request, larger ones in
     * parts, and a failed upload leaves no half object behind.
     */
    async upload(key, stream, onProgress = () => {}) {
      const target = fullKey(key)
      let pending = []
      let pendingSize = 0
      let sent = 0
      let uploadId = null
      const parts = []

      const sendPart = async (body) => {
        if (!uploadId) {
          const { text } = await request('POST', target, { query: { uploads: '' } })
          uploadId = tag(text, 'UploadId')
          if (!uploadId) throw new S3Error(502, 'The storage did not start the upload')
        }
        const number = parts.length + 1
        const { headers } = await request('PUT', target, {
          query: { partNumber: String(number), uploadId },
          body,
        })
        parts.push({ number, etag: headers.get('etag') })
        sent += body.length
        onProgress(sent)
      }

      try {
        for await (const chunk of stream) {
          pending.push(chunk)
          pendingSize += chunk.length
          if (pendingSize >= PART) {
            const body = Buffer.concat(pending)
            pending = []
            pendingSize = 0
            await sendPart(body)
          }
        }
        const rest = Buffer.concat(pending)
        if (!uploadId) {
          await request('PUT', target, { body: rest })
          onProgress(rest.length)
          return rest.length
        }
        if (rest.length) await sendPart(rest)
        const xml =
          '<CompleteMultipartUpload>' +
          parts
            .map(
              (part) =>
                `<Part><PartNumber>${part.number}</PartNumber><ETag>${part.etag}</ETag></Part>`
            )
            .join('') +
          '</CompleteMultipartUpload>'
        const { text } = await request('POST', target, {
          query: { uploadId },
          body: Buffer.from(xml),
          headers: { 'content-type': 'application/xml' },
        })
        // A 200 can still carry an error
        if (/<Error>/.test(text))
          throw new S3Error(502, `The storage did not finish the upload: ${tag(text, 'Message')}`)
        return sent
      } catch (error) {
        if (uploadId)
          await request('DELETE', target, { query: { uploadId }, allow: [404] }).catch(() => {})
        throw error
      }
    },
  }
}

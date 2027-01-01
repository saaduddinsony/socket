// Signs requests as the programs of AWS do (Signature Version 4), written apart from Socket's own check of them
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'

export const sha = (text) => createHash('sha256').update(text).digest('hex')
const mac = (key, text) => createHmac('sha256', key).update(text).digest()
const code = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
export const pathOf = (...parts) => parts.join('/').split('/').map(code).join('/')
const queryOf = (pairs) => Object.entries(pairs).map(([k, v]) => [code(k), code(String(v))]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((p) => p.join('=')).join('&')
const stamp = (at) => at.toISOString().replace(/[-:]|\.\d+/g, '')

export const client = (base, keys, { region = 'eu-west-1' } = {}) => {
  const root = new URL(base)
  const seal = (time, method, path, query, headers, payload) => {
    const names = Object.keys(headers).sort()
    const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`
    const key = ['aws4_request'].reduce(mac, mac(mac(mac(`AWS4${keys.secret}`, time.slice(0, 8)), region), 's3'))
    const request = [method, path, query, ...names.map((n) => `${n}:${String(headers[n]).trim()}`), '', names.join(';'), payload].join('\n')
    return { key, scope, names, signature: mac(key, ['AWS4-HMAC-SHA256', time, scope, sha(request)].join('\n')).toString('hex') }
  }
  /** A request with its signature in a header */
  const ask = async (method, path, { query = {}, headers = {}, body = '', payload, at = new Date(), pieces, change = {} } = {}) => {
    const full = `${root.pathname}${path}`
    const time = stamp(at)
    payload ??= pieces ? 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' : sha(body)
    const signed = { host: root.host, 'x-amz-date': time, 'x-amz-content-sha256': payload, ...(keys.token ? { 'x-amz-security-token': keys.token } : {}), ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) }
    if (pieces) signed['x-amz-decoded-content-length'] = String(Buffer.byteLength(body))
    const { key, scope, names, signature } = seal(time, method, full, queryOf(query), signed, payload)
    if (pieces) {
      let last = signature
      const parts = []
      const bytes = Buffer.from(body)
      for (let from = 0; ; from += pieces) {
        const part = bytes.subarray(from, from + pieces)
        last = mac(key, ['AWS4-HMAC-SHA256-PAYLOAD', time, scope, last, sha(''), sha(part)].join('\n')).toString('hex')
        parts.push(Buffer.from(`${part.length.toString(16)};chunk-signature=${last}\r\n`), part, Buffer.from('\r\n'))
        if (!part.length) break
      }
      body = Buffer.concat(parts)
    }
    const q = queryOf(query)
    const { host, ...sent } = signed
    const reply = await fetch(`${root.origin}${full}${q && `?${q}`}`, { method, body: ['GET', 'HEAD'].includes(method) ? undefined : (change.body ?? body), headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${keys.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`, ...change.headers } })
    const text = await reply.text()
    return { status: reply.status, headers: reply.headers, text, code: /<Code>([^<]*)/.exec(text)?.[1], all: (name) => [...text.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((m) => m[1]) }
  }
  /** An address that works by itself for a while */
  const link = (method, path, { query = {}, headers = {}, seconds = 60, at = new Date() } = {}) => {
    const full = `${root.pathname}${path}`
    const time = stamp(at)
    const signed = { host: root.host, ...headers }
    const all = { ...query, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${keys.id}/${time.slice(0, 8)}/${region}/s3/aws4_request`, 'X-Amz-Date': time, 'X-Amz-Expires': seconds, 'X-Amz-SignedHeaders': Object.keys(signed).sort().join(';'), ...(keys.token ? { 'X-Amz-Security-Token': keys.token } : {}) }
    return `${root.origin}${full}?${queryOf(all)}&X-Amz-Signature=${seal(time, method, full, queryOf(all), signed, 'UNSIGNED-PAYLOAD').signature}`
  }
  return { ask, link }
}

/** A small storage that speaks S3, checks every signature and keeps its files in memory */
export const storage = async ({ id = 'stand-in', secret = 'a-secret-of-it', bucket = 'away', region = 'eu-west-1', page = 3 } = {}) => {
  const files = new Map()
  const parts = new Map()
  const seen = []
  let broken = null
  const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const server = createServer(async (request, reply) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const url = new URL(request.url, 'http://x')
    const say = (status, text = '', headers = {}) => reply.writeHead(status, { 'content-length': Buffer.byteLength(text), ...headers }).end(request.method === 'HEAD' ? '' : text)
    const no = (status, code) => say(status, `<Error><Code>${code}</Code></Error>`)
    const [, from, key] = /^\/([^/]+)\/?(.*)$/.exec(decodeURIComponent(url.pathname)) ?? []
    const query = Object.fromEntries(url.searchParams)
    seen.push(`${request.method} ${key} ${url.search}`)
    const said = /Credential=([^/]+)\/(\d+)\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w+)/.exec(request.headers.authorization ?? '')
    if (said?.[1] !== id) return no(403, 'InvalidAccessKeyId')
    const names = said[4].split(';')
    if (request.headers['x-amz-content-sha256'] !== sha(body) || !names.includes('host')) return no(400, 'XAmzContentSHA256Mismatch')
    const text = [request.method, url.pathname, queryOf(query), ...names.map((n) => `${n}:${request.headers[n]}`), '', names.join(';'), sha(body)].join('\n')
    const right = mac(['s3', 'aws4_request'].reduce((k, t) => mac(k, t), mac(mac(`AWS4${secret}`, said[2]), said[3])), ['AWS4-HMAC-SHA256', request.headers['x-amz-date'], `${said[2]}/${said[3]}/s3/aws4_request`, sha(text)].join('\n')).toString('hex')
    if (right !== said[5]) return no(403, 'SignatureDoesNotMatch')
    if (said[3] !== region) return no(400, 'AuthorizationHeaderMalformed')
    if (from !== bucket) return no(404, 'NoSuchBucket')
    if (broken?.(request.method, key)) return no(403, 'AccessDenied')
    if (request.method === 'GET' && !key) {
      if ('uploads' in query) return say(200, '<ListMultipartUploadsResult></ListMultipartUploadsResult>')
      const all = [...files.keys()].filter((one) => one.startsWith(query.prefix ?? '') && one > (query['continuation-token'] ?? query['start-after'] ?? '')).sort()
      const shown = all.slice(0, page)
      const more = all.length > page
      return say(200, `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${shown.at(-1)}</NextContinuationToken>` : ''}${shown.map((one) => `<Contents><Key>${xml(encodeURIComponent(one))}</Key><LastModified>${files.get(one).at.toISOString()}</LastModified><Size>${files.get(one).body.length}</Size></Contents>`).join('')}</ListBucketResult>`)
    }
    if (request.method === 'POST' && 'uploads' in query) return parts.set(`u&${parts.size}`, []), say(200, `<R><UploadId>u&amp;${parts.size - 1}</UploadId></R>`)
    if (request.method === 'PUT' && query.uploadId) return (parts.get(query.uploadId)[query.partNumber] = body), say(200, '', { etag: `"${query.partNumber}-${body.length}"` })
    if (request.method === 'POST' && query.uploadId) {
      const list = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>&quot;([^&]+)&quot;/g)]
      if (list.some(([, n, e]) => e !== `${n}-${parts.get(query.uploadId)[n]?.length}`)) return say(200, '<Error><Code>InvalidPart</Code></Error>')
      return files.set(key, { body: Buffer.concat(list.map(([, n]) => parts.get(query.uploadId)[n])), at: new Date() }), say(200, '<R/>')
    }
    if (request.method === 'POST' && 'delete' in query) {
      for (const [, one] of body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)) files.delete(one)
      return say(200, '<DeleteResult/>')
    }
    const source = request.headers['x-amz-copy-source']
    if (source) {
      const other = files.get(decodeURIComponent(source).slice(bucket.length + 2))
      return other ? (files.set(key, { ...other, at: new Date() }), say(200, '<CopyObjectResult/>')) : no(404, 'NoSuchKey')
    }
    if (request.method === 'PUT') return files.set(key, { body, at: new Date(), type: request.headers['content-type'] }), say(200)
    if (request.method === 'DELETE') return files.delete(key), say(204)
    const file = files.get(key)
    if (!file) return no(404, 'NoSuchKey')
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
    const part = range ? file.body.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined) : file.body
    reply.writeHead(range ? 206 : 200, { 'content-length': part.length }).end(request.method === 'HEAD' ? '' : part)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://localhost:${server.address().port}`, id, secret, bucket, region, files, seen, fail: (when) => (broken = when), close: () => server.close() }
}

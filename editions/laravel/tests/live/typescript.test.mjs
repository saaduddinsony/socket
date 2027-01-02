// Functions in TypeScript run in Deno. They reach the internet and their own project, and nothing else inside.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

const there = spawnSync('deno', ['--version']).status === 0

describe('functions in TypeScript', { skip: there ? false : 'there is no Deno here' }, () => {
  let socket, boss, neighbour, port
  const seen = []
  const items = '/api/platform/functions/default/items'
  const make = async (slug, code) => assert.equal((await boss.as('POST', items, { body: { slug, entrypoint: 'index.ts', verify_jwt: false, files: { 'index.ts': code } } })).status, 201)
  const call = (slug, body, from = socket) => from.send('POST', `/functions/v1/${slug}`, { headers: from.anon, body })
  const tries = `
    import net from 'node:net'
    import http from 'node:http'
    Deno.serve(async (request) => {
      const { hosts, port } = await request.json()
      const out: Record<string, string> = {}
      const one = async (name: string, work: () => Promise<unknown>) => {
        let wait = 0
        const late = new Promise((_, no) => (wait = setTimeout(() => no(new Error('late')), 4000)))
        out[name] = await Promise.race([work(), late]).then(() => 'reached', (error) => 'no: ' + error.message + ' ' + (error.cause?.message ?? ''))
        clearTimeout(wait)
      }
      for (const host of hosts) {
        const bare = host.replace(/[\\[\\]]/g, '')
        await one('fetch ' + host, () => fetch('http://' + host + ':' + port + '/fetch'))
        await one('connect ' + host, async () => (await Deno.connect({ hostname: bare, port })).close())
        // For a name with two addresses Deno refuses the line, but tells the program and not the line
        let refused = (_: PromiseRejectionEvent) => {}
        await one('node ' + host, () => new Promise((yes, no) => {
          refused = (event) => { event.preventDefault(); no(event.reason) }
          addEventListener('unhandledrejection', refused)
          const line = net.connect(port, bare, () => { line.destroy(); yes(1) })
          line.on('error', no)
        }))
        removeEventListener('unhandledrejection', refused)
      }
      await one('proxy', () => fetch('http://example.com/', { client: Deno.createHttpClient({ proxy: { url: 'http://localhost:' + port } }) } as RequestInit))
      await one('websocket', () => new Promise((yes, no) => { const line = new WebSocket('ws://localhost:' + port + '/ws'); line.onopen = yes; line.onerror = (event) => no(new Error((event as ErrorEvent).message)) }))
      await one('dns', () => Deno.resolveDns('example.com', 'A', { nameServer: { ipAddr: '127.0.0.1', port } }))
      await one('listen', async () => Deno.listen({ port: 0 }).close())
      return Response.json(out)
    })`

  before(async () => {
    neighbour = createServer((request, response) => {
      seen.push(request.url)
      response.end('inner')
    })
    neighbour.on('connection', () => seen.push('a connection'))
    await new Promise((done) => neighbour.listen(0, '0.0.0.0', done))
    port = neighbour.address().port
    socket = await start({ inside: '' })
    boss = await socket.signIn()
  })
  after(async () => {
    neighbour?.close()
    await socket?.stop()
  })

  test('answer with what they were sent', async () => {
    await make('echo', `Deno.serve(async (request) => new Response(await request.text(), { headers: { 'x-was': request.method, 'content-type': 'text/plain' } }))`)
    const long = 'a line that is long enough\n'.repeat(20_000)
    const { status, text, headers } = await socket.send('POST', '/functions/v1/echo', { headers: { ...socket.anon, 'content-type': 'text/plain' }, body: long, raw: true })
    assert.deepEqual([status, headers.get('x-was'), text === long], [200, 'POST', true])
    assert.deepEqual([(await call('echo', '')).status, (await socket.send('GET', '/functions/v1/echo', { headers: socket.anon })).text], [200, ''])
  })

  test('reach no address inside, by whatever name', async () => {
    await make('tries', tries)
    const own = Object.values(networkInterfaces()).flat().find(({ family, internal, address }) => family === 'IPv4' && !internal && /^(10|127|172|192\.168|192\.0\.2)\./.test(address))?.address
    const { status, json } = await call('tries', { port, hosts: ['127.0.0.1', 'localhost', '2130706433', '0x7f.1', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', ...(own ? [own, `[::ffff:${own}]`] : [])] })
    assert.equal(status, 200)
    assert.deepEqual(Object.entries(json).filter(([, said]) => !/net access/.test(said)), [])
    assert.ok(Object.keys(json).length > 20)
    assert.deepEqual(seen, [])
  })

  test('reach their own project all the same', async () => {
    await make('home', `Deno.serve(async (request) => {
      const headers = { apikey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, authorization: 'Bearer ' + Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') }
      const at = Deno.env.get('SUPABASE_URL')
      const body = await request.text()
      const bucket = await fetch(at + '/storage/v1/bucket', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"name":"things"}' })
      const bytes = new Uint8Array(200_000).map((_, at) => at * 7)
      const [up, down, users] = [
        await fetch(at + '/storage/v1/object/things/a.bin', { method: 'POST', headers, body: bytes }),
        new Uint8Array(await (await fetch(new Request(at + '/storage/v1/object/things/a.bin', { headers }))).arrayBuffer()),
        await Promise.all([1, 2, 3].map(() => fetch(at + '/auth/v1/admin/users', { headers }).then((answer) => answer.json()))),
      ]
      const missing = await fetch(at + '/rest/v1/nothing_here', { headers })
      return Response.json({ body, bucket: bucket.status, up: up.status, same: down.length === bytes.length && down.every((one, at) => one === bytes[at]), users: users.map((one) => Array.isArray(one.users)), missing: missing.status, ok: missing.ok })
    })`)
    const { json } = await call('home', { hello: 'there' })
    assert.deepEqual(json, { body: '{"hello":"there"}', bucket: 200, up: 200, same: true, users: [true, true, true], missing: 404, ok: false })
  })

  test('cannot have Socket call another address for them', async () => {
    await make('forged', `Deno.serve(async () => {
      Deno.stderr.writeSync(new TextEncoder().encode('\\x1e' + JSON.stringify({ ask: 99, url: 'http://127.0.0.1:${port}/forged', method: 'GET' }) + '\\n'))
      await new Promise((done) => setTimeout(done, 700))
      return new Response('done')
    })`)
    assert.equal((await call('forged', {})).text, 'done')
    assert.deepEqual(seen, [])
  })

  test('reach a machine inside that whoever runs the server has named, and only as a whole', async () => {
    await socket.stop()
    socket = await start({ inside: `127.0.0.1 localhost:${port}` })
    boss = await socket.signIn()
    await make('tries', tries)
    const { json } = await call('tries', { port, hosts: ['127.0.0.1', '127.0.0.2'] })
    assert.equal(json['fetch 127.0.0.1'], 'reached')
    assert.match(json['fetch 127.0.0.2'], /net access/)
    await socket.stop()
    socket = await start({ inside: `127.0.0.1:${port}` })
    boss = await socket.signIn()
    await make('tries', tries)
    assert.match((await call('tries', { port, hosts: ['127.0.0.1'] })).json['fetch 127.0.0.1'], /net access/)
  })
})

// The small Postgres in the dashboard's tab has to start, however the web server names its files.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const script = readFileSync(new URL('../../dashboard/socket-dashboard.js', import.meta.url), 'utf8')
// The shortest program there is
const program = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])

/** The script as a page loads it, in front of a server that answers with this type */
function page(type, status = 200) {
  const asked = []
  const window = {
    fetch: async (input) => {
      asked.push(String(input.url ?? input))
      return new Response(status === 200 ? program : 'no', { status, headers: type === null ? {} : { 'content-type': type } })
    },
  }
  const location = new URL('https://example.com/socket/project/default')
  vm.runInNewContext(script, { window, location, document: { currentScript: { src: 'https://example.com/socket/socket-dashboard.js?1' }, addEventListener() {} }, URL, Request, Response, Headers, console })
  return { fetch: window.fetch, asked }
}

for (const type of ['application/octet-stream', 'text/plain', null, 'application/wasm']) {
  test(`a program that comes as ${type ?? 'nothing'} starts`, async () => {
    const { fetch, asked } = page(type)
    for (const input of ['https://example.com/socket/pglite/pglite.wasm', new URL('https://example.com/socket/pglite/initdb.wasm')]) {
      const { module } = await WebAssembly.instantiateStreaming(fetch(input, { credentials: 'same-origin' }))
      assert.ok(module instanceof WebAssembly.Module)
    }
    assert.equal(asked.length, 2)
  })
}

test('a file that is missing stays missing, and other files keep their type', async () => {
  assert.equal((await page('text/html', 404).fetch('https://example.com/socket/pglite/pglite.wasm')).status, 404)
  assert.equal((await page('text/plain').fetch('https://example.com/socket/pglite/pglite.data')).headers.get('content-type'), 'text/plain')
  assert.equal((await page('text/plain').fetch('https://elsewhere.example/pglite/pglite.wasm')).headers.get('content-type'), 'text/plain')
})

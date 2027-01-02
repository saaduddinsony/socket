import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import vm from 'node:vm'
import { owner, start } from './harness.mjs'

describe('the installer', () => {
  let socket
  before(async () => (socket = await start()))
  after(() => socket.stop())

  test('is shut once Socket is installed', async () => {
    assert.equal((await socket.send('GET', '/install')).status, 302)
    for (const step of ['database', 'run']) {
      const again = await socket.send('POST', `/install/${step}`, { body: { ...socket.form('x'), login: 'thief' } })
      assert.equal(again.status, 409)
    }
    assert.equal(socket.code(), null, 'the setup code is gone')
    assert.equal((await socket.signIn('thief')).status, 401)
  })

  test('its settings and code cannot be read over the web', async () => {
    for (const path of ['/config.php', '/.env', '/.htaccess', '/.user.ini', '/../config.php', '/%2e%2e/composer.json', '/..%2fcomposer.json', '/system/composer.json', '/storage/logs/laravel.log', '/index.php/../../composer.json', '/data/config.php']) {
      const { text } = await socket.raw(path)
      assert.doesNotMatch(text, /jwt_secret|"require"|DB_PASSWORD|RewriteEngine|auto_prepend/, path)
    }
  })

  test('the owner gets in with the login they chose, and nobody without it', async () => {
    assert.equal((await socket.signIn()).status, 200)
    assert.equal((await socket.signIn(owner.username, 'wrong password!')).status, 401)
    assert.equal((await socket.send('GET', '/api/platform/projects')).status, 401)
  })
})

describe('before it is installed', () => {
  let socket
  before(async () => (socket = await start({ install: false })))
  after(() => socket.stop())

  test('the installer wants the code from the file', async () => {
    await socket.send('GET', '/install')
    for (const code of ['', 'wrong', null, ['x'], { a: 1 }]) {
      const tried = await socket.send('POST', '/install/database', { body: socket.form(code) })
      assert.equal(tried.status, 422)
      assert.match(tried.json.message, /setup code/)
    }
  })

  test('nothing answers as if it were a project', async () => {
    assert.ok((await socket.send('GET', '/rest/v1/')).status >= 400)
    assert.equal((await socket.send('GET', '/api/platform/projects')).status, 503)
  })

  /** The page as a browser has it: its own script runs, and the fields are typed in. */
  async function openPage() {
    const { text } = await socket.raw('/install')
    assert.match(text, /<form id="setup" method="post"/, 'never sends passwords in an address')
    assert.match(text, /<button id="go" disabled>/, 'does nothing before its script has run')
    const ids = [...text.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id)
    const elements = Object.fromEntries(ids.map((id) => [id, { id, textContent: '', value: '', focus() {}, select() {}, append() {} }]))
    elements.go.disabled = true
    let typed = {}
    const page = vm.createContext({
      document: { getElementById: (id) => elements[id] ?? null, querySelectorAll: () => [], createElement: () => ({ querySelector: () => ({}) }) },
      FormData: function () { return Object.entries(typed) },
      fetch: async (path, options) => {
        if (!options?.method) return { ok: false, text: async () => '' }
        const answer = await socket.send(options.method, path.slice(path.indexOf('/install')), { body: JSON.parse(options.body) })
        return { ok: answer.status < 400, status: answer.status, json: async () => answer.json }
      },
      console, setTimeout,
    })
    vm.runInContext(/<script>([^]*)<\/script>/.exec(text)[1], page)
    return { elements, type: (values) => (typed = values), submit: () => elements.setup.onsubmit({ preventDefault() {} }) }
  }

  test('what was typed never stays in the address', async () => {
    const sent = await socket.send('GET', '/install?code=ABCD-2345&password=secret&login_password=secret')
    assert.equal(sent.status, 302)
    assert.doesNotMatch(String(sent.headers?.get?.('location') ?? ''), /secret|ABCD/)
    const plain = await fetch(`${socket.url}/install/run`, { method: 'POST', body: new URLSearchParams(socket.form(socket.code())) })
    assert.equal(plain.status, 400)
    assert.match(await plain.text(), /Nothing was installed/)
  })

  test('the page itself says what is wrong, and installs', async () => {
    const page = await openPage()
    assert.equal(page.elements.go.disabled, false)
    assert.equal(page.elements.say.textContent, '')
    page.type(socket.form('WRONG-CODE'))
    await page.submit()
    assert.match(page.elements.say.textContent, /setup code is not right/)
    assert.equal(page.elements.go.disabled, false)
    page.type(socket.form(socket.code()))
    await page.submit()
    assert.equal(page.elements.say.className, 'say ', page.elements.say.textContent)
    assert.equal(page.elements.form.hidden, true)
    assert.match(page.elements.command.value, /socket:cron/)
    assert.equal((await socket.signIn()).status, 200)
  })
})

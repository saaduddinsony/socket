import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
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
})

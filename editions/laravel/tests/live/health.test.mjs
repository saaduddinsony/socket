// What Socket finds wrong with itself, and telling the owner about it
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { mailbox, start } from './harness.mjs'

let socket, owner, web, mail, got, says
const page = async (project = 'default') => (await owner.as('GET', `/api/platform/issues?project=${project}`)).json
const save = (body) => owner.as('PUT', '/api/platform/issues/alerts', { body })
const at = (path) => join(socket.data, path)
const ago = (path, seconds) => utimesSync(at(path), Date.now() / 1000 - seconds, Date.now() / 1000 - seconds)
const cron = async () => {
  if (existsSync(at('health.php'))) ago('health.php', 60)
  assert.equal((await socket.send('POST', `/cron/${socket.config().cron_token}`)).status, 200)
}
/** A visit after a long silence, and what it found */
const visit = async () => {
  ago('health.php', 700)
  const was = readFileSync(at('health.php'), 'utf8')
  await socket.send('GET', '/auth/v1/health', { headers: socket.anon })
  for (const until = Date.now() + 6000; Date.now() < until && readFileSync(at('health.php'), 'utf8') === was; await new Promise((r) => setTimeout(r, 50)));
  await new Promise((r) => setTimeout(r, 300))
}
const open = async () => (await page()).issues.filter((issue) => !issue.endedAt)

before(async () => {
  got = []
  says = () => [200, {}]
  web = createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    got.push({ url: request.url, headers: request.headers, body: JSON.parse(body) })
    const [status, headers] = says()
    response.writeHead(status, headers).end('ok')
  })
  await new Promise((done) => web.listen(0, '127.0.0.1', done))
  mail = await mailbox()
  socket = await start({ inside: `localhost 127.0.0.1:${web.address().port}` })
  owner = await socket.signIn()
})
after(() => {
  web.close()
  mail.close()
  socket.stop()
})

test('the page says what was looked at, and that all is well', async () => {
  await cron()
  const { issues, alerts, status } = await page()
  assert.deepEqual(issues, [])
  assert.equal(status.on, true)
  assert.ok(Date.now() - Date.parse(status.lastRunAt) < 20_000)
  assert.deepEqual(Object.fromEntries(status.checks.map((one) => [one.check, one.ran])), { services: true, disk: true, database: true, backups: true, certificate: false, errors: true, update: false })
  assert.match(status.checks.find((one) => one.check === 'certificate').note, /no https/)
  assert.deepEqual([alerts.webhookUrl, alerts.webhookHeaderNames, alerts.emailTo], [null, [], null])
  assert.match(alerts.cannotSend, /neither a webhook/)
  const none = await owner.as('POST', '/api/platform/issues/alerts/test')
  assert.equal(none.json.delivered, false)
})

test('an address for alerts is looked at before it is saved, and its keys are not shown again', async () => {
  for (const body of [{ webhookUrl: 'ftp://example.com' }, { webhookUrl: 'nonsense' }, { webhookUrl: 'https://me:word@example.com/x' }, { webhookUrl: 'http://127.0.0.1:1/x' }, { webhookUrl: 'http://10.0.0.8/x' }, { webhookUrl: 'http://example.com/x' }, { emailTo: 'nobody' }, { emailTo: Array.from({ length: 11 }, (_, i) => `a${i}@example.com`).join() },
    { webhookUrl: 'https://example.com/x', webhookHeaders: 'no colon' }, { webhookUrl: 'https://example.com/x', webhookHeaders: 'Host: other' }, { webhookUrl: 'https://example.com/x', webhookHeaders: { 'x-a': 'one\r\nx-b: two' } }]) assert.equal((await save(body)).status, 400, JSON.stringify(body))
  const url = `http://127.0.0.1:${web.address().port}/in`
  const saved = await save({ webhookUrl: url, webhookHeaders: 'Authorization: Bearer the-key-of-it\nX-Team: a', emailTo: '' })
  assert.equal(saved.status, 200, saved.text)
  assert.deepEqual([saved.json.webhookUrl, saved.json.webhookHeaderNames, saved.json.cannotSend], [url, ['Authorization', 'X-Team'], null])
  for (const file of readdirSync(socket.data)) if (/\.php$/.test(file)) assert.doesNotMatch(readFileSync(at(file), 'utf8'), /the-key-of-it/, file)
  const sent = await owner.as('POST', '/api/platform/issues/alerts/test')
  assert.deepEqual(sent.json, { delivered: true, failures: [] })
  const [{ headers, body }] = got.splice(0)
  assert.deepEqual([headers.authorization, headers['x-team'], body.event, body.source], ['Bearer the-key-of-it', 'a', 'test', 'socket'])
  assert.match(body.text, /^Test alert/)
  // Saved again without headers they stay, and at another address they do not
  assert.deepEqual((await save({ webhookUrl: url + '/two' })).json.webhookHeaderNames, ['Authorization', 'X-Team'])
  assert.deepEqual((await save({ webhookUrl: 'https://elsewhere.example/x' })).json.webhookHeaderNames, [])
  await save({ webhookUrl: url })
})

test('a cron entry that stopped is told once, and once more when it runs again', async () => {
  ago('projects/default/jobs.cron', 7200)
  await visit()
  let [issue, ...rest] = await open()
  assert.deepEqual([issue?.title, issue?.severity, rest.length, issue?.openAlert], ['The cron entry stopped running', 'warning', 0, 'sent'])
  assert.equal(got.length, 1)
  assert.match(got[0].body.text, /^Warning: The cron entry stopped running \(127\.0\.0\.1\)\nScheduled jobs/)
  assert.equal(got[0].body.issue.id, issue.id)
  await visit()
  assert.equal((await open()).length, 1)
  assert.equal(got.length, 1, 'not again while it lasts')
  await cron()
  assert.equal((await open()).length, 1, 'one good look is not the end yet')
  await cron()
  assert.equal((await open()).length, 0)
  const ended = (await page()).issues[0]
  assert.deepEqual([ended.id, ended.endAlert], [issue.id, 'sent'])
  assert.match(got[1].body.text, /^Over: The cron entry stopped running/)
  await cron()
  assert.equal(got.length, 2)
  got.length = 0
})

test('many errors are a problem, also by mail', async () => {
  await owner.as('PATCH', '/api/platform/auth/default/config', { body: { SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_ADMIN_EMAIL: 'app@example.com', RATE_LIMIT_EMAIL_SENT: 0 } })
  await Promise.all(Array.from({ length: 22 }, (_, i) => socket.send('POST', '/auth/v1/invite', { headers: socket.service, body: { email: `x${i}@example.com` } })))
  await owner.as('PATCH', '/api/platform/auth/default/config', { body: { SMTP_PORT: String(mail.port) } })
  assert.equal((await save({ webhookUrl: '', emailTo: 'ann@example.com; bo@example.com' })).status, 200)
  await cron()
  const [issue] = await open()
  assert.match(issue.title, /^Sign-in had \d+ errors in 10 minutes$/)
  assert.equal(issue.openAlert, 'sent')
  for (const who of ['ann@example.com', 'bo@example.com']) {
    const { raw, text } = await mail.to(who)
    assert.match(raw, /^Subject: Warning: Sign-in had/m)
    assert.match(text, /Began: /)
  }
  // Another project sees only its own problems and those of the installation
  const made = await owner.as('POST', '/api/platform/projects', { body: { name: 'Second' } })
  assert.ok(made.status < 300, made.text)
  assert.deepEqual((await page(made.json.ref)).issues.filter((one) => one.projectRef === 'default'), [])
})

test('what cannot be told is said on the page, and tried only so often', async () => {
  const url = `http://127.0.0.1:${web.address().port}/in`
  says = () => [302, { location: 'http://127.0.0.1:1/' }]
  await save({ webhookUrl: url, webhookHeaders: '', emailTo: '' })
  ago('projects/default/jobs.cron', 7200)
  got.length = 0
  for (let i = 0; i < 7; i++) await visit()
  const issue = (await open()).find((one) => one.check === 'services')
  assert.match(issue.openAlert, /answered 302 and points to another address/)
  assert.equal(got.filter(({ body }) => body.issue.check === 'services').length, 5)
  // A new address is told at once
  says = () => [200, {}]
  await save({ webhookUrl: url + '/new' })
  await visit()
  assert.equal((await open()).find((one) => one.check === 'services').openAlert, 'sent')
})

test('a damaged list of problems begins anew', async () => {
  writeFileSync(at('health.php'), '<?php exit; ?>\n{"issues":')
  await cron()
  assert.ok((await page()).status.lastRunAt)
  unlinkSync(at('health.php'))
  await cron()
  assert.ok((await page()).status.lastRunAt)
})

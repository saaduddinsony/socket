// The update button, on a package as a host has it: the program in "system" beside index.php, and another one that comes as a zip.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { db, mysql, owner } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const top = mkdtempSync(join(tmpdir(), 'socket-package-'))
const web = join(top, 'public_html')
const releases = join(top, 'github')
const version = readFileSync(join(root, 'packages/core/src/Contract/Api.php'), 'utf8').match(/VERSION = '([^']+)'/)[1]
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const run = (command, args, options = {}) => {
  const done = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1e9, ...options })
  if (done.status !== 0) throw new Error(`${command}: ${done.stderr || done.stdout}`)
  return done.stdout
}

/** What build.sh makes, from the files of this copy */
const makePackage = (folder, number) => {
  mkdirSync(join(folder, 'system/dashboard/monaco-editor'), { recursive: true })
  for (const name of ['index.php', '.htaccess', '.user.ini']) cpSync(join(root, 'public', name), join(folder, name))
  cpSync(join(root, 'INSTALL.txt'), join(folder, 'INSTALL.txt'))
  for (const part of ['app', 'bootstrap', 'config', 'packages', 'resources', 'routes', 'artisan', 'vendor']) run('cp', ['-R', join(root, part), join(folder, 'system')])
  writeFileSync(join(folder, 'system/dashboard/pages.json'), '["index","404"]')
  writeFileSync(join(folder, 'system/dashboard/index.html'), `<html><head></head>${number}</html>`)
  writeFileSync(join(folder, 'system/dashboard/monaco-editor/editor.js'), `"${number}"`)
  appendFileSync(join(folder, '.htaccess'), `# of ${number}\n`)
  number === 50 || appendFileSync(join(folder, 'index.php'), `// of ${number}\n`)
  writeFileSync(join(folder, 'system/package.php'), `<?php return ['version' => '${version}', 'package' => '${number}', 'commit' => 'x${number}', 'made' => 'm${number}', 'php' => '8.3'];\n`)
  run('php', ['-r', 'require $argv[1]."/system/vendor/autoload.php"; App\\Socket\\Updater::pack($argv[1]);', folder])
}
const name = (number) => `socket-php-${version}-${number}.zip`
const sumOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const says = (value) => writeFileSync(join(releases, 'says.json'), JSON.stringify(value))
/** Puts a release on the list */
const entry = (number, files = [name(number), `${name(number)}.sha256`], more = {}) => ({
  tag_name: `laravel-${version}-${number}`, draft: false, prerelease: true, published_at: '2027-01-02T10:00:00Z', body: `- News of ${number}\n- And more`,
  assets: files.map((file) => ({ name: file, state: 'uploaded', size: existsSync(join(releases, file)) ? statSync(join(releases, file)).size : 1, digest: null })), ...more,
})
const list = (...entries) => writeFileSync(join(releases, 'list.json'), JSON.stringify([{ tag_name: 'v9.9.9', draft: false, body: 'The full edition', assets: [] }, { tag_name: `laravel-${version}-999`, draft: true, assets: [] }, { tag_name: 'laravel-next-998', draft: false, assets: [] }, ...entries]))
/** Zips a package. What is done to it in between makes it a bad one. */
const release = (number, change = () => {}) => {
  const work = join(top, `make-${number}`)
  rmSync(join(releases, name(number)), { force: true })
  makePackage(join(work, 'socket'), number)
  change(join(work, 'socket'))
  run('sh', ['-c', `zip -qr1 "$1" socket -x socket/system/package.php && zip -q1 "$1" socket/system/package.php`, 'sh', join(releases, name(number))], { cwd: work })
  rmSync(work, { recursive: true })
  writeFileSync(join(releases, `${name(number)}.sha256`), `${sumOf(join(releases, name(number)))}  ${name(number)}\n`)
}

let server, port, url, cookie, keys
const env = { ...process.env, SOCKET_TEST_RELEASES: releases, SOCKET_ALLOW_LOCAL_REQUESTS: 'localhost', PHP_CLI_SERVER_WORKERS: '6' }
delete env.SOCKET_DATA
const stand = ['-d', `auto_prepend_file=${join(here, 'releases.php')}`]
const serve = async () => {
  port ??= await new Promise((done) => { const one = createServer().listen(0, '127.0.0.1', () => { const { port } = one.address(); one.close(() => done(port)) }) })
  url = `http://127.0.0.1:${port}`
  const begin = () => { server = spawn('php', ['-d', 'enable_post_data_reading=0', '-d', 'post_max_size=1', '-d', 'memory_limit=128M', '-S', `127.0.0.1:${port}`, '-t', web, join(here, 'package-router.php')], { env, stdio: process.env.SHOW ? 'inherit' : 'ignore', detached: true }) }
  begin()
  for (let tries = 0; tries < 200; tries++) {
    if (await fetch(`${url}/`, { redirect: 'manual' }).then(() => true, () => false)) return
    await sleep(50)
    // The port may be held for a moment by what was just ended
    if (server.exitCode !== null) begin()
  }
  throw new Error('The server does not start')
}
/** Ends everything in the middle of whatever it does */
const kill = async () => { const gone = new Promise((done) => server.once('exit', done)); process.kill(-server.pid, 'SIGKILL'); await gone }
const send = async (method, path, body, headers = {}) => {
  const answer = await fetch(url + path, { method, redirect: 'manual', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
  const text = await answer.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: answer.status, text, json, headers: answer.headers }
}
const boss = (method, path, body) => send(method, path, body, { cookie, origin: url })
const status = async (ask = '') => (await boss('GET', `/api/self-hosted/updates${ask}`)).json
const check = async () => { const data = dataFolder(); rmSync(join(data, 'releases.php'), { force: true }); return status('?refresh=true') }
const start = (number) => boss('POST', '/api/self-hosted/updates', { version: `${version} (package ${number})`, backup: false })
const dataFolder = () => join(top, readdirSync(top).find((one) => one.startsWith('.socket-')))
const leftovers = () => readdirSync(web).filter((one) => one.startsWith('data-update'))
/** Asks as the dashboard does, until the update is over */
const finish = async () => {
  for (const until = Date.now() + 90_000; Date.now() < until; await sleep(200)) {
    const now = await boss('GET', '/api/self-hosted/updates')
    if (now.status === 200 && now.json.job.state !== 'running') return now.json
  }
  throw new Error(`The update does not end: ${JSON.stringify(await status())}`)
}
const clean = async () => { for (let tries = 0; tries < 60 && leftovers().length; tries++) { await status(); await sleep(200) } assert.deepEqual(leftovers(), []) }
const rows = async () => (await send('GET', '/rest/v1/kept?select=word&order=id', undefined, keys)).json
const running = () => readFileSync(join(web, 'system/package.php'), 'utf8').match(/'package' => '(\d+)'/)[1]

before(async () => {
  mkdirSync(releases, { recursive: true })
  says({})
  makePackage(web, 50)
  const settings = [mysql ? 'mysql' : 'pgsql', db.hostname, db.port || (mysql ? '3306' : '5432'), db.pathname.slice(1), decodeURIComponent(db.username), decodeURIComponent(db.password)]
  run('php', [join(here, 'empty.php'), ...settings])
  list()
  await serve()
  await send('GET', '/install')
  const code = readFileSync([top, web, dataFolder()].map((folder) => join(folder, 'socket-setup-code.php')).find(existsSync), 'utf8').match(/Setup code: (\S+)/)[1]
  const [driver, host, dbPort, database, user, password] = settings
  const done = await send('POST', '/install/run', { code, driver, host, port: dbPort, database, user, password, login: owner.username, login_password: owner.password })
  assert.ok(done.json?.done, done.text)
  const project = JSON.parse(readFileSync(join(dataFolder(), 'config.php'), 'utf8').replace(/^.*?\?>/s, '')).projects.default
  keys = { apikey: project.service_key, authorization: `Bearer ${project.service_key}` }
  cookie = (await send('POST', '/api/self-hosted/sign-in', owner)).headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
  assert.equal((await send('POST', '/socket/v1/admin/schema/apply', { sql: 'create table public.kept (id bigint generated always as identity primary key, word text); alter table public.kept enable row level security;' }, keys)).status, 200)
  await send('POST', '/rest/v1/kept', [{ word: 'one' }, { word: 'two' }], keys)
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
})
after(() => {
  try { process.kill(-server.pid, 'SIGKILL') } catch {}
  rmSync(top, { recursive: true, force: true })
})

test('nothing newer: the newest release of the full edition, drafts and odd tags do not count', async () => {
  const now = await check()
  assert.deepEqual([now.currentVersion, now.checkEnabled, now.updateAvailable, now.latest, now.canInstall, now.checkError], [`${version} (package 50)`, true, false, null, false, null])
  assert.ok(now.checkedAt)
  assert.equal((await start(51)).status, 409)
})

test('the answer is kept: the dashboard asks GitHub once, and a visitor who is not signed in learns nothing', async () => {
  list(entry(50), entry(49))
  rmSync(join(releases, 'asked'), { force: true })
  await check()
  for (let times = 0; times < 5; times++) await status()
  assert.equal(readFileSync(join(releases, 'asked'), 'utf8').trim().split('\n').length, 1)
  assert.equal((await status()).latest.version, `${version} (package 50)`)
  assert.equal((await send('GET', '/api/self-hosted/updates')).status, 401)
  assert.equal((await send('POST', '/api/self-hosted/updates', { version: 'x' })).status, 401)
})

test('GitHub limits a shared address: the feed answers in its place, and where nothing does, it says so', async () => {
  says({ 'list.json': 403 })
  writeFileSync(join(releases, 'feed.atom'), `<?xml version="1.0"?><feed>${[['v1.0.0', 1], [`laravel-${version}-51`, 2]].map(([tag]) => `<entry><updated>2027-01-02T10:00:00Z</updated><link rel="alternate" type="text/html" href="https://github.com/saaduddinsony/socket/releases/tag/${tag}"/></entry>`).join('')}</feed>`)
  const fed = await check()
  assert.deepEqual([fed.updateAvailable, fed.latest.version, fed.checkError], [true, `${version} (package 51)`, null])
  says({ 'list.json': 0, 'feed.atom': 0 })
  const shut = await check()
  assert.equal(shut.updateAvailable, false)
  assert.match(shut.checkError, /could not reach GitHub/)
  says({})
})

test('files under other names are not touched, and the way by hand is named', async () => {
  const odd = [name(51).replaceAll('.', '_'), `${name(51)}.data`]
  list(entry(51, odd))
  const now = await check()
  assert.deepEqual([now.updateAvailable, now.canInstall], [true, false])
  assert.match(now.cannotInstallReason, /names.*By hand/s)
  assert.equal((await start(51)).status, 400)
})

test('only an owner is offered an update, and only an owner can begin one', async () => {
  list(entry(51))
  writeFileSync(join(releases, name(51)), 'x')
  writeFileSync(join(releases, `${name(51)}.sha256`), 'x')
  assert.equal((await check()).canInstall, true)
  const team = '/api/platform/organizations/default-org-slug/members/invitations'
  const invited = (await boss('POST', team, { email: 'admin@example.com', role_id: 2 })).json
  await send('POST', `${team}/${invited.token}`, { username: 'helper', password: 'a-long-password' })
  const helper = { cookie: (await send('POST', '/api/self-hosted/sign-in', { username: 'helper', password: 'a-long-password' })).headers.getSetCookie().map((line) => line.split(';')[0]).join('; '), origin: url }
  const seen = (await send('GET', '/api/self-hosted/updates?refresh=true', undefined, helper)).json
  assert.deepEqual([seen.currentVersion, seen.updateAvailable, seen.latest, seen.canInstall], [`${version} (package 50)`, false, null, false])
  const wanted = { version: `${version} (package 51)` }
  assert.equal((await send('POST', '/api/self-hosted/updates', wanted, helper)).status, 403)
  assert.equal((await send('GET', '/api/self-hosted/cron', undefined, helper)).status, 403)
  assert.match((await boss('GET', '/api/self-hosted/cron')).json.command, /artisan socket:cron >\/dev\/null 2>&1$/)
  // Another website can't press it for the owner
  assert.equal((await send('POST', '/api/self-hosted/updates', wanted, { cookie, origin: 'https://elsewhere.example' })).status, 403)
  assert.equal((await status()).job.state, 'idle')
})

test('a download that is not what the release says is thrown away', async () => {
  release(51)
  const right = readFileSync(join(releases, `${name(51)}.sha256`), 'utf8')
  list(entry(51))
  for (const [text, why] of [[`${'0'.repeat(64)}  ${name(51)}\n`, /checksum is another one/], [right.replace('-51.zip', '-52.zip'), /doesn't hold the checksum/], ['<html>', /doesn't hold the checksum/]]) {
    writeFileSync(join(releases, `${name(51)}.sha256`), text)
    await check()
    assert.equal((await start(51)).status, 202)
    const over = await finish()
    assert.equal(over.job.state, 'failed')
    assert.equal(over.job.rolledBack, true)
    assert.match(over.job.error, why)
  }
  await clean()
  assert.equal(existsSync(join(dataFolder(), 'update.zip')), false)
  assert.equal(running(), '50')
  // The backup came first each time
  assert.ok((await boss('GET', '/api/platform/database/default/backups')).text.includes('manual'))
  writeFileSync(join(releases, `${name(51)}.sha256`), right)
})

test('a zip with a name or a thing that no package has ends before the first file is written', async () => {
  const good = readFileSync(join(releases, name(51)))
  const php = `$zip = new ZipArchive; $zip->open($argv[1]); if ($argv[2] === 'link') { $zip->addFromString('socket/system/link', '/etc/passwd'); $zip->setExternalAttributesName('socket/system/link', ZipArchive::OPSYS_UNIX, 0120777 << 16); } else { $zip->addFromString($argv[2], 'x'); } $zip->close();`
  for (const bad of ['socket/../../out.php', 'socket/system/../../../out.php', 'socket/system\\..\\out.php', '/socket/system/out.php', 'other/out.php', 'socket/out.php', 'link']) {
    writeFileSync(join(releases, name(51)), good)
    run('php', ['-r', php, join(releases, name(51)), bad])
    writeFileSync(join(releases, `${name(51)}.sha256`), `${sumOf(join(releases, name(51)))}  ${name(51)}\n`)
    await check()
    await start(51)
    const over = await finish()
    assert.equal(over.job.state, 'failed', bad)
    assert.match(over.job.error, /The zip holds/, bad)
    assert.equal(run('find', [top, '-name', 'out.php']), '', bad)
  }
  writeFileSync(join(releases, name(51)), good)
  await clean()
  assert.equal(running(), '50')
})

test('a version that does not start goes, and the one from before answers again', async () => {
  release(51, (folder) => writeFileSync(join(folder, 'system/config/app.php'), '<?php this is no PHP'))
  list(entry(51))
  await check()
  await start(51)
  const over = await finish()
  assert.equal(over.job.state, 'failed')
  assert.equal(over.job.rolledBack, true)
  assert.match(over.job.error, /did not start here.*syntax error/s)
  assert.equal(over.currentVersion, `${version} (package 50)`)
  assert.equal(running(), '50')
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
  await clean()
})

test('broken off again and again, an update still ends whole, and everything of the owner is there', { timeout: 300_000 }, async () => {
  release(52)
  list(entry(52), entry(51))
  const host = '# php -- BEGIN cPanel-generated handler, do not edit\nAddHandler x .php\n# php -- END cPanel-generated handler, do not edit\n'
  appendFileSync(join(web, '.htaccess'), `\n${host}`)
  writeFileSync(join(web, '.user.ini'), 'memory_limit = 256M\n')
  await boss('GET', '/monaco-editor/editor.js')
  assert.equal(readFileSync(join(web, 'monaco-editor/editor.js'), 'utf8'), '"50"')
  const settings = readFileSync(join(dataFolder(), 'config.php'), 'utf8')
  const note = readFileSync(join(web, 'system/data-folder.php'), 'utf8')
  says({ breaks: 2, slow: 150 })
  await check()
  assert.equal((await start(52)).status, 202)
  assert.equal((await start(52)).status, 409)
  // Ended at once by the host, in whatever it was doing, and called again
  for (const wait of [300, 900, 1500, 700, 2500]) {
    await sleep(wait)
    await kill()
    assert.ok(['50', '52'].includes(running()))
    await serve()
    await status()
  }
  const over = await finish()
  assert.equal(over.job.state, 'done', over.job.error)
  assert.deepEqual([over.currentVersion, over.updateAvailable, over.latest.notes], [`${version} (package 52)`, false, '- News of 52\n- And more'])
  assert.equal(running(), '52')
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
  assert.equal(readFileSync(join(dataFolder(), 'config.php'), 'utf8'), settings)
  assert.equal(readFileSync(join(web, 'system/data-folder.php'), 'utf8'), note)
  // The host's own lines came along, and what the owner wrote stayed
  const access = readFileSync(join(web, '.htaccess'), 'utf8')
  assert.ok(access.includes('# of 52') && ! access.includes('# of 50') && access.endsWith(host), access.slice(-300))
  assert.equal(readFileSync(join(web, '.user.ini'), 'utf8'), 'memory_limit = 256M\n')
  assert.ok(readFileSync(join(web, 'index.php'), 'utf8').endsWith('// of 52\n'))
  await clean()
  assert.equal(existsSync(join(dataFolder(), 'update.zip')), false)
  assert.ok((await boss('GET', '/monaco-editor/editor.js')).text.includes('52'))
})

test('wherever the change of the folders breaks off, the next request ends it, and all others wait', { timeout: 120_000 }, async () => {
  const folder = `data-update-${'ab'.repeat(10)}x`
  const there = join(web, folder)
  const note = (phase) => writeFileSync(join(web, 'data-update.php'), `<?php exit; ?>\n${JSON.stringify({ phase, at: Math.floor(Date.now() / 1000), folder, from: '52', to: '53' })}`)
  const many = async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => send('GET', '/rest/v1/kept?select=word&order=id', undefined, keys)))
    for (const answer of answers) assert.deepEqual([answer.status, answer.json], [200, [{ word: 'one' }, { word: 'two' }]])
    assert.equal(existsSync(join(web, 'data-update.php')), false)
    assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
  }
  const fresh = (number) => {
    mkdirSync(join(there, 'front'), { recursive: true })
    run('cp', ['-R', join(web, 'system'), join(there, 'new')])
    writeFileSync(join(there, 'new/package.php'), readFileSync(join(there, 'new/package.php'), 'utf8').replace(/'(\d+)', 'commit' => '[^']*'/, `'${number}', 'commit' => 'y${number}'`))
  }
  // Before the first folder changed its name, and between the two
  for (const between of [false, true]) {
    fresh(53)
    between && renameSync(join(web, 'system'), join(there, 'old'))
    note('swap')
    await many()
    assert.equal(running(), '53')
    // and back, in the same way
    for (const half of [false, true]) {
      half && renameSync(join(web, 'system'), join(there, 'failed'))
      note('back')
      const answer = await rows()
      assert.deepEqual(answer, [{ word: 'one' }, { word: 'two' }])
      assert.equal(running(), '52')
      if (!half) {
        renameSync(join(web, 'system'), join(there, 'old'))
        renameSync(join(there, 'failed'), join(web, 'system'))
      }
    }
    rmSync(there, { recursive: true })
  }
  // One that is stopped each time it tries is given up
  fresh(53)
  renameSync(join(web, 'system'), join(there, 'old'))
  renameSync(join(there, 'new'), join(web, 'system'))
  writeFileSync(join(web, 'system/config/app.php'), '<?php posix_kill(posix_getpid(), 9);')
  note('trial')
  for (let tries = 0; tries < 8 && existsSync(join(web, 'data-update.php')); tries++) {
    await send('GET', '/').catch(() => null)
    if (server.exitCode !== null || server.signalCode !== null) await serve().catch(() => null)
  }
  assert.equal(running(), '52')
  await kill().catch(() => null)
  await serve()
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
  // A note that names anything else is thrown away, and nothing is moved
  writeFileSync(join(web, 'data-update.php'), `<?php exit; ?>\n${JSON.stringify({ phase: 'swap', at: 1, folder: '../elsewhere' })}`)
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
  assert.equal(running(), '52')
  await clean()
})

test('the cron goes on with an update that nobody looks at any more, and its next run is the new version', { timeout: 120_000 }, async () => {
  release(54)
  list(entry(54))
  says({})
  await check()
  assert.equal((await start(54)).status, 202)
  while ((await status()).job.step?.startsWith('Backing up')) await sleep(50)
  await kill()
  for (let times = 0; times < 12 && running() === '52'; times++) spawnSync('php', [...stand, join(web, 'system/artisan'), 'socket:cron'], { env, encoding: 'utf8' })
  spawnSync('php', [...stand, join(web, 'system/artisan'), 'socket:cron'], { env })
  assert.equal(running(), '54')
  assert.equal(existsSync(join(web, 'data-update.php')), false)
  await serve()
  assert.equal((await finish()).job.state, 'done')
  assert.deepEqual(await rows(), [{ word: 'one' }, { word: 'two' }])
})

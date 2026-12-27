// A web server that shows every file it finds and knows nothing of .htaccess, which is what nginx does
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createDoor, request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { db, owner } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const edition = join(here, '..', '..')
const freePort = () => new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) }) })
const files = (folder) => readdirSync(folder, { recursive: true }).map((name) => join(folder, name)).filter((path) => statSync(path).isFile())

/** The package as it lies on a host: the program inside the website, and nothing outside it may be touched */
const account = () => {
  const site = join(mkdtempSync(join(tmpdir(), 'socket-closed-')), 'site')
  const top = join(site, 'socket')
  mkdirSync(join(top, 'system'), { recursive: true })
  for (const name of ['index.php', '.htaccess', '.user.ini']) cpSync(join(edition, 'public', name), join(top, name))
  for (const name of ['app', 'bootstrap', 'config', 'packages', 'resources', 'routes', 'vendor', 'artisan', 'probe.php', 'composer.json']) cpSync(join(edition, name), join(top, 'system', name), { recursive: true })
  for (const name of ['LICENSE', 'NOTICE']) cpSync(join(edition, '..', '..', name), join(top, 'system', name))
  writeFileSync(join(top, 'system', 'composer.lock'), '{}')
  writeFileSync(join(top, 'system', 'package.php'), "<?php return ['package' => '0'];")
  const packed = spawnSync('php', ['-r', 'require $argv[1]."/vendor/autoload.php"; App\\Socket\\Needless::pack($argv[1]);', join(top, 'system')], { encoding: 'utf8' })
  assert.equal(packed.stdout + packed.stderr, '')
  // As build.sh does: a zip keeps no empty folder but this one
  spawnSync('find', [join(top, 'system'), '-type', 'd', '-empty', '-not', '-path', '*/bootstrap/cache', '-delete'])
  const limits = ['-d', `open_basedir=${site}`, '-d', `sys_temp_dir=${site}`, '-d', 'enable_post_data_reading=0', '-d', 'post_max_size=1', '-d', 'display_errors=1']
  const servers = []
  const doors = []
  /** @param {boolean} careful whether this server keeps to .htaccess */
  const serve = async (careful) => {
    const router = join(site, 'careful.php')
    writeFileSync(router, `<?php if (preg_match('#^/socket/(system|data(-[^/]*)?)(/|$)#', $_SERVER['REQUEST_URI'])) { http_response_code(403); return true; } return false;`)
    const { SOCKET_DATA, PHP_CLI_SERVER_WORKERS, ...env } = process.env
    // Four servers of PHP's that answer one request each at a time, with a door in front, as the workers of a host.
    // PHP's own way to have several workers is an experiment, which now and then takes the whole server down.
    const free = await Promise.all(Array.from({ length: 4 }, async () => {
      const port = await freePort()
      const server = spawn('php', [...limits, '-S', `127.0.0.1:${port}`, '-t', site, ...(careful ? [router] : [])], { env, stdio: 'ignore', detached: true })
      server.on('exit', (code, signal) => signal === 'SIGTERM' || console.error(`PHP's server on port ${port} ended by itself: ${code ?? signal}`))
      servers.push(server)
      for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) if (await fetch(`http://127.0.0.1:${port}/socket/index.php`).then(() => true, () => false)) break
      return port
    }))
    const waiting = []
    const door = createDoor(async (asked, answer) => {
      const port = free.pop() ?? (await new Promise((next) => waiting.push(next)))
      const leave = () => (waiting.length ? waiting.shift()(port) : free.push(port))
      const sent = request({ host: '127.0.0.1', port, path: asked.url, method: asked.method, headers: { ...asked.headers, connection: 'close' }, agent: false }, (got) => {
        answer.writeHead(got.statusCode, got.headers)
        got.on('close', leave).pipe(answer)
      })
      sent.on('error', (error) => (leave(), answer.destroy(error)))
      asked.pipe(sent)
    })
    await new Promise((open) => door.listen(0, '127.0.0.1', open))
    doors.push(door)
    const url = `http://127.0.0.1:${door.address().port}/socket`
    return (path, body, headers = {}) =>
      new Promise((done, fail) => {
        const sent = request(url + path, { agent: false, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers } }, async (answer) => {
          let text = ''
          for await (const part of answer.setEncoding('utf8')) text += part
          done({ status: answer.statusCode, text })
        })
        sent.on('error', fail).end(body && JSON.stringify(body))
      })
  }
  const mysql = db.protocol.startsWith('mysql')
  const settings = [mysql ? 'mysql' : 'pgsql', db.hostname, db.port || (mysql ? '3306' : '5432'), db.pathname.slice(1), decodeURIComponent(db.username), decodeURIComponent(db.password)]
  return {
    top,
    serve,
    data: () => readdirSync(top).filter((name) => /^data-[0-9a-f]{20}$/.test(name)).map((name) => join(top, name)),
    empty: () => spawnSync('php', [join(here, 'empty.php'), ...settings]),
    form: () => {
      const [driver, host, port, database, user, password] = settings
      const code = readFileSync(join(top, 'socket-setup-code.php'), 'utf8').match(/Setup code: (\S+)/)[1]
      return { code, driver, host, port, database, user, password, login: owner.username, login_password: owner.password }
    },
    /** Runs a line of PHP inside Socket, as its own code would */
    inside: (code) => {
      const start = `require '${top}/system/vendor/autoload.php'; App\\Socket\\Install::boot('${top}/system', '${top}'); $app = require '${top}/system/bootstrap/app.php'; $app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap();`
      const { status, stdout, stderr } = spawnSync('php', [...limits, '-r', start + code], { encoding: 'utf8' })
      assert.equal(status, 0, stdout + stderr)
      return stdout
    },
    stop: () => {
      for (const door of doors) door.close()
      for (const server of servers) try { process.kill(-server.pid) } catch {}
      rmSync(dirname(site), { recursive: true, force: true })
    },
  }
}

describe('a web server that ignores .htaccess', () => {
  let host, open, careful
  before(async () => {
    host = account()
    host.empty()
    ;[open, careful] = await Promise.all([host.serve(false), host.serve(true)])
  })
  after(() => host.stop())

  test('first visitors who come at once share one data folder', async () => {
    for (let round = 0; round < 15; round++) {
      for (const folder of host.data()) rmSync(folder, { recursive: true })
      rmSync(join(host.top, 'system', 'data-folder.php'), { force: true })
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => (n % 2 ? open : careful)('/install')))
      assert.deepEqual(answers.map(({ status }) => status), Array(8).fill(200))
      assert.equal(host.data().length, 1)
    }
  })

  test('the set-up refuses there, and says what to do', async () => {
    const page = await open('/install')
    assert.equal(page.status, 200, page.text)
    assert.doesNotMatch(page.text, /data-[0-9a-f]{20}/, 'the page does not give the folder away')
    const refused = await open('/install/run', host.form())
    assert.equal(refused.status, 422)
    assert.match(JSON.parse(refused.text).message, /location \^~ \/socket\/system\/ \{ return 404; \} location \^~ \/socket\/data- \{ return 404; \}/)
    assert.equal(host.data().length, 1)
    assert.ok(!existsSync(join(host.data()[0], 'config.php')), 'nothing was installed')
  })

  test('the package holds nothing that a visitor could read', async () => {
    const inside = files(host.top).map((path) => relative(host.top, path))
    const others = inside.filter((path) => !path.endsWith('.php') && !path.startsWith('data-'))
    assert.deepEqual(others.filter((path) => !/^system\/vendor\/symfony\/(error-handler\/Resources\/assets|translation\/Resources\/data)\//.test(path)).sort(), ['.htaccess', '.user.ini', 'system/artisan'])
    for (const path of [...inside.filter((path) => path.startsWith('system/packages/core/resources/')), 'system/licences.php', 'system/package.php', 'system/data-folder.php', 'system/artisan.php', 'system/probe.php', 'socket-setup-code.php']) assert.equal((await open(`/${path}`)).text, '', path)
    const licences = readFileSync(join(host.top, 'system', 'licences.php'), 'utf8')
    for (const name of ['Socket', 'laravel/framework', 'symfony/http-foundation']) assert.match(licences, new RegExp(`^======== ${name}$`, 'm'))
  })

  test('it installs once the folders are closed', async () => {
    const done = await careful('/install/run', host.form())
    assert.equal(done.status, 200, done.text)
    assert.equal(host.data().length, 1, 'one data folder')
    assert.ok(!existsSync(join(host.top, 'data-probe')), 'the questions leave nothing behind')
  })

  test('the command for the cron entry works in the package', () => {
    // As a host's cron starts it: PHP by its full path, from another folder, with next to no environment and no terminal
    const php = spawnSync('sh', ['-c', 'command -v php'], { encoding: 'utf8' }).stdout.trim()
    const run = (...given) => spawnSync(php, [join(host.top, 'system', 'artisan.php'), ...given], { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] })
    const [data] = host.data()
    rmSync(join(data, 'projects/default/jobs.cron'), { force: true })
    const { status, stdout, stderr } = run('socket:cron')
    assert.equal(status, 0, stdout + stderr)
    assert.ok(existsSync(join(data, 'projects/default/jobs.cron')), 'the jobs were looked through')
    assert.match(run('list').stdout, /socket:reset-login/)
  })

  test('no file of the owner can be read by its address, even by somebody who knows it', async () => {
    host.inside(`Illuminate\\Support\\Facades\\Log::error('a-secret-in-the-log ?><?php echo 1;'); file_put_contents(App\\Socket\\Install::here()->path('laravel/logs/laravel.log'), '');`)
    const [data] = host.data()
    const logs = files(join(data, 'laravel'))
    assert.ok(logs.some((path) => readFileSync(path, 'utf8').includes('a-secret-in-the-log')), 'the log is written')
    const config = JSON.parse(readFileSync(join(data, 'config.php'), 'utf8').split('\n').slice(1).join('\n'))
    const secrets = ['a-secret-in-the-log', config.app_key, config.cron_token, config.db.password, config.projects.default.jwt_secret, config.projects.default.service_key]
    for (const path of files(data)) {
      const { text } = await open('/' + relative(host.top, path))
      for (const secret of secrets) assert.ok(!text.includes(secret), `${relative(data, path)} shows ${secret}`)
    }
  })

  test('nobody is told where the data folder is', async () => {
    const name = host.data()[0].split('/').pop()
    for (const path of ['/', '/install', '/data/', '/data/config.php', '/data/laravel/logs/laravel.log', '/system/data-folder.php', '/system/', '/api/platform/projects', '/rest/v1/', '/storage/v1/object/x/y', '/cron/x', '/v1/projects/default', '/system/resources/install.php', '/system/bootstrap/app.php', '/system/routes/web.php']) {
      const { text } = await open(path)
      assert.ok(!text.includes(name), path)
    }
  })

  test('an update over an older install closes what that one left open', async () => {
    const [data] = host.data()
    const old = join(host.top, 'data')
    renameSync(data, old)
    writeFileSync(join(host.top, 'system', 'data-folder.php'), `<?php exit; // ${old}\n`)
    for (const folder of ['laravel/framework/cache', 'laravel/framework/views']) mkdirSync(join(old, folder), { recursive: true })
    writeFileSync(join(old, 'laravel/logs/laravel.log'), 'an old secret')
    writeFileSync(join(old, 'laravel/logs/socket-2026-12-26.log'), 'an old secret')
    writeFileSync(join(old, 'laravel/framework/cache/services-0.27.0.php'), "<?php return array (\n  'providers' => \n  array (")
    writeFileSync(join(host.top, 'system', 'composer.json'), '{"name": "socket/laravel"}')
    writeFileSync(join(host.top, 'system', 'composer.lock'), '{}')
    writeFileSync(join(host.top, 'system', 'vendor', 'laravel', 'framework', 'README.md'), 'old')
    writeFileSync(join(host.top, 'system', 'packages', 'core', 'resources', 'system.sql'), 'old')
    // Several visitors at once are the first to see the new version
    const answers = await Promise.all(Array.from({ length: 12 }, () => open('/sign-in')))
    assert.ok(answers.every(({ status, text }) => status < 500 && !/Set up Socket/.test(text)), answers.map(({ status }) => status).join())
    assert.ok(!existsSync(old))
    for (const name of ['composer.json', 'composer.lock', 'vendor/laravel/framework/README.md', 'packages/core/resources/system.sql']) assert.ok(!existsSync(join(host.top, 'system', name)), name)
    assert.equal(host.data().length, 1)
    const left = files(host.data()[0])
    assert.ok(!left.some((path) => path.endsWith('.log') || path.includes('/framework/')), left.join('\n'))
    assert.doesNotMatch((await open('/data/laravel/logs/laravel.log')).text, /old secret/)
    const signed = await open('/api/self-hosted/sign-in', { username: owner.username, password: owner.password })
    assert.equal(signed.status, 200, 'the owner and the settings are still there')
  })

  test('an update brings the functions of a Postgres database up to date', { skip: db.protocol.startsWith('mysql') }, () => {
    const there = "$there = fn () => app(App\\Socket\\Projects::class)->find('default')->db->value(\"select to_regprocedure('socket.look(text)') is not null\") ? 'there' : 'gone';"
    assert.equal(host.inside(`${there} app(App\\Socket\\Projects::class)->find('default')->db->raw('drop function socket.look(text)'); echo $there();
      App\\Socket\\Install::here()->change(function (array $config) { $config['projects']['default']['helpers'] = 'of an older version'; return $config; });`), 'gone')
    assert.equal(host.inside(`${there} echo $there();`), 'there')
  })

  test('an update whose program folder was removed first finds the data again', async () => {
    rmSync(join(host.top, 'system', 'data-folder.php'))
    assert.ok((await open('/sign-in')).status < 400)
    assert.equal(host.data().length, 1)
    assert.match(readFileSync(join(host.top, 'system', 'data-folder.php'), 'utf8'), /installed/)
  })

  test('a data folder out of reach is not taken for a new install', async () => {
    const [data] = host.data()
    renameSync(data, join(host.top, 'elsewhere'))
    for (const path of ['/', '/install']) {
      const { status, text } = await open(path)
      assert.equal(status, 503)
      assert.match(text, /is gone or cannot be read/)
      assert.ok(!text.includes(data.split('/').pop()), 'its name stays hidden')
    }
    assert.deepEqual(host.data(), [])
    renameSync(join(host.top, 'elsewhere'), data)
    assert.ok((await open('/sign-in')).status < 400)
  })

  test('says which folder it cannot write to, and works again once it can', async () => {
    const [data] = host.data()
    renameSync(join(data, 'sessions'), join(data, 'kept'))
    writeFileSync(join(data, 'sessions'), 'in the way')
    const { status, text } = await open('/sign-in')
    assert.equal(status, 503)
    assert.match(text, /cannot make a folder in data-…/)
    rmSync(join(data, 'sessions'))
    renameSync(join(data, 'kept'), join(data, 'sessions'))
    assert.ok((await open('/sign-in')).status < 400)
  })
})

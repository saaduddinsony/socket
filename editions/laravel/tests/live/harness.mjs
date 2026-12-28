// Installs Socket the way its owner does, in a folder and a database of its own, and talks to it over
// HTTP. SOCKET_TEST_DB says where the database is: mysql://user:password@127.0.0.1:3306/socket_test
import { spawn, spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
export const db = new URL(process.env.SOCKET_TEST_DB ?? 'mysql://root:root@127.0.0.1:3306/socket_test')
export const mysql = db.protocol === 'mysql:'
export const owner = { username: 'owner', password: 'correct horse battery' }

const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')
export const token = (claims, secret, header = { alg: 'HS256', typ: 'JWT' }) => {
  const text = `${b64(header)}.${b64(claims)}`
  return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`
}
export const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())

/** A small mail server that keeps what it is given */
export const mailbox = async () => {
  const mails = []
  const server = createServer((socket) => {
    let text = ''
    let data = null
    const say = (line) => socket.write(line + '\r\n')
    say('220 test')
    socket.on('data', (chunk) => {
      text += chunk.toString()
      for (let end = text.indexOf('\r\n'); end !== -1; end = text.indexOf('\r\n')) {
        const line = text.slice(0, end)
        text = text.slice(end + 2)
        if (data !== null) {
          if (line === '.') {
            mails.push(data.join('\n'))
            data = null
            say('250 ok')
          } else data.push(line.replace(/^\.\./, '.'))
        } else if (/^DATA/i.test(line)) {
          data = []
          say('354 go on')
        } else if (/^QUIT/i.test(line)) {
          say('221 bye')
          socket.end()
        } else say('250 ok')
      }
    })
    socket.on('error', () => {})
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const plain = (mail) => {
    const parts = mail.split(/\n--[^\n]+\n/)
    return parts
      .map((part) => {
        const [head, ...body] = part.split('\n\n')
        const all = body.join('\n\n')
        if (/quoted-printable/i.test(head)) return Buffer.from(all.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString()
        return /base64/i.test(head) ? Buffer.from(all, 'base64').toString() : all
      })
      .join('\n')
  }
  return {
    port: server.address().port,
    /** The newest mail to somebody, once it is there */
    async to(address, wait = 5000) {
      for (const until = Date.now() + wait; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
        const found = mails.findIndex((mail) => new RegExp(`^To:.*${address.replace(/[.+]/g, '\\$&')}`, 'im').test(mail))
        if (found !== -1) {
          const [mail] = mails.splice(found, 1)
          return { raw: mail, text: plain(mail) }
        }
      }
      return null
    },
    close: () => server.close(),
  }
}

export const start = async ({ install = true, inside = 'localhost' } = {}) => {
  const data = mkdtempSync(join(tmpdir(), 'socket-live-'))
  const settings = [mysql ? 'mysql' : 'pgsql', db.hostname, db.port || (mysql ? '3306' : '5432'), db.pathname.slice(1), decodeURIComponent(db.username), decodeURIComponent(db.password)]
  if (install) {
    const emptied = spawnSync('php', [join(here, 'empty.php'), ...settings], { encoding: 'utf8' })
    if (emptied.status !== 0) throw new Error(emptied.stderr || emptied.stdout)
  }
  let port, url, server
  // Whoever took the port in between answers in its place: then the server ended, and another port is due
  const serve = async () => {
    for (let tries = 0; tries < 5; tries++) {
      port ??= await freePort()
      url = `http://127.0.0.1:${port}`
      server = spawn('php', ['-d', 'enable_post_data_reading=0', '-d', 'post_max_size=1', '-d', 'memory_limit=128M', '-S', `127.0.0.1:${port}`, '-t', join(root, 'public'), join(here, 'router.php')], {
        env: { ...process.env, SOCKET_DATA: data, SOCKET_ALLOW_LOCAL_REQUESTS: inside, PHP_CLI_SERVER_WORKERS: '4' },
        stdio: process.env.SHOW ? 'inherit' : 'ignore',
        detached: true,
      })
      const ended = () => server.exitCode !== null || server.signalCode !== null
      for (const until = Date.now() + 10_000; Date.now() < until && !ended(); await new Promise((r) => setTimeout(r, 50))) {
        if ((await fetch(`${url}/install`).then(() => true, () => false)) && !(await new Promise((r) => setTimeout(() => r(ended()), 20)))) return
      }
      if (!ended()) return
      port = undefined
    }
    throw new Error('The test server does not start')
  }
  await serve()

  const send = async (method, path, { body, headers = {}, raw = false } = {}) => {
    const text = body !== undefined && !raw && !(body instanceof FormData)
    const response = await fetch(url + path, { method, redirect: 'manual', headers: { ...(text ? { 'content-type': 'application/json' } : {}), ...headers }, body: text ? JSON.stringify(body) : body })
    const answer = await response.text()
    let json = null
    try {
      json = JSON.parse(answer)
    } catch {}
    return { status: response.status, headers: response.headers, text: answer, json }
  }
  /** The path goes out exactly as it is written, "../" included */
  const raw = (path, method = 'GET', headers = {}) =>
    new Promise((done, fail) => {
      const sent = request({ host: '127.0.0.1', port, path, method, headers }, (response) => {
        let text = ''
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => done({ status: response.statusCode, headers: response.headers, text }))
      })
      sent.on('error', fail)
      sent.end()
    })
  const [driver, host, dbPort, database, user, password] = settings
  const form = (code) => ({ code, driver, host, port: dbPort, database, user, password, login: owner.username, login_password: owner.password })
  const config = () => JSON.parse(readFileSync(join(data, 'config.php'), 'utf8').replace(/^.*?\?>/s, ''))
  const socket = {
    url,
    data,
    send,
    raw,
    form,
    config,
    /** The code that only somebody with access to the files can read */
    code: () => {
      for (const folder of [data, root, join(root, 'public')]) {
        const name = readdirSync(folder).find((name) => name === 'socket-setup-code.php')
        if (name) return readFileSync(join(folder, name), 'utf8').match(/Setup code: (\S+)/)[1]
      }
      return null
    },
    /** Signs in to the dashboard. The answer sends requests as that person. */
    async signIn(username = owner.username, password = owner.password) {
      const { status, headers, json } = await send('POST', '/api/self-hosted/sign-in', { body: { username, password } })
      const cookie = headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
      return { status, json, cookie, as: (method, path, options = {}) => send(method, path, { ...options, headers: { cookie, origin: url, ...options.headers } }) }
    },
    /** Ends every program of the server at once, in the middle of whatever it does, and starts it again */
    async crash() {
      const gone = new Promise((done) => server.once('exit', done))
      process.kill(-server.pid, 'SIGKILL')
      await gone
      await serve()
    },
    stop() {
      try {
        process.kill(-server.pid)
      } catch {}
      // PHP may still write a last file while it ends, above all PHP in a container
      for (let tries = 30; ; tries--) {
        try {
          rmSync(data, { recursive: true, force: true })
          break
        } catch (error) {
          if (!tries) throw error
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        }
      }
      if (!install) rmSync(join(root, 'public', 'socket-setup-code.php'), { force: true })
    },
  }
  if (install) {
    // Tests that install at the same moment share this copy's "public", and with it the file with the code
    let done
    for (let tries = 0; !done?.json?.done && tries < 5; tries++) {
      if (tries && !/setup code/i.test(done.text)) break
      await send('GET', '/install')
      done = await send('POST', '/install/run', { body: form(socket.code()) })
    }
    if (!done.json?.done) {
      socket.stop()
      throw new Error(`Socket could not be installed: ${done.text}`)
    }
    const project = config().projects.default
    const with_ = (key, jwt = key) => ({ apikey: key, authorization: `Bearer ${jwt}` })
    Object.assign(socket, {
      project,
      anon: with_(project.anon_key),
      service: with_(project.service_key),
      as: (jwt) => with_(project.anon_key, jwt),
      sign: (claims) => token({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, ...claims }, project.jwt_secret),
      sql: (sql) => send('POST', '/socket/v1/admin/schema/apply', { headers: with_(project.service_key), body: { sql } }),
      async user(email, password = 'a-long-password') {
        const made = await send('POST', '/auth/v1/admin/users', { headers: with_(project.service_key), body: { email, password, email_confirm: true } })
        const session = await send('POST', '/auth/v1/token?grant_type=password', { headers: with_(project.anon_key), body: { email, password } })
        return { id: made.json.id, email, password, jwt: session.json.access_token, refresh: session.json.refresh_token, headers: with_(project.anon_key, session.json.access_token) }
      },
    })
  }
  return socket
}

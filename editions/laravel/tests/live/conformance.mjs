// Installs Socket for the test and runs the conformance suite against it
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { mailbox, start } from './harness.mjs'

const socket = await start()
const mail = await mailbox()
const owner = await socket.signIn()
await owner.as('PATCH', '/api/platform/auth/default/config', {
  body: { DISABLE_SIGNUP: false, EXTERNAL_ANONYMOUS_USERS_ENABLED: true, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'app@example.com' },
})
const { json: token } = await owner.as('POST', '/api/platform/profile/access-tokens', { body: { name: 'conformance', access: 'read' } })
const suite = spawn('npx', ['vitest', 'run', ...process.argv.slice(2)], {
  cwd: join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'conformance'),
  env: { ...process.env, SOCKET_URL: socket.url, SOCKET_ANON_KEY: socket.project.anon_key, SOCKET_SERVICE_KEY: socket.project.service_key, SOCKET_ACCESS_TOKEN: token.token },
  stdio: 'inherit',
})
suite.on('exit', (code) => {
  mail.close()
  socket.stop()
  process.exit(code ?? 1)
})

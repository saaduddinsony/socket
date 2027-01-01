// The time of an answer doesn't tell who has an account here. This file runs by itself: node --test timing.test.mjs
// It compares an address that has one with an address that has none, and two that have none with each other. A busy
// machine makes all of them slow alike, so the second difference says how much of the first is chance.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mailbox, start } from './harness.mjs'

const rounds = Number(process.env.ROUNDS ?? 32) // an address may sign up 100 times an hour
const password = 'a-long-Password-1'
let socket, mail
const settings = async (body) => assert.equal((await (await socket.signIn()).as('PATCH', '/api/platform/auth/default/config', { body })).status, 200)

before(async () => {
  socket = await start()
  mail = await mailbox()
  await settings({ DISABLE_SIGNUP: false, MAILER_AUTOCONFIRM: false, SITE_URL: 'https://app.example.com', RATE_LIMIT_EMAIL_SENT: 0, RATE_LIMIT_OTP: 0, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'app@example.com' })
  // What most apps have: a profile for each new user
  const made = await socket.sql(`create table public.profiles (id uuid primary key references auth.users (id) on delete cascade, name text);
    create function public.welcome() returns trigger language plpgsql security definer set search_path = '' as $$ begin insert into public.profiles (id, name) values (new.id, new.raw_user_meta_data ->> 'name'); return new; end $$;
    create trigger welcome after insert on auth.users for each row execute function public.welcome();`)
  assert.equal(made.status, 200, made.text)
})
after(() => {
  mail.close()
  socket.stop()
})

const asked = {
  'signup': (email) => ['signup', { email, password, data: { name: 'Ann' } }],
  'otp': (email) => ['otp', { email }],
  'recover': (email) => ['recover', { email }],
  'resend a confirmation': (email) => ['resend', { type: 'signup', email }],
  'resend a change': (email) => ['resend', { type: 'email_change', email }],
}
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

for (const [name, request] of Object.entries(asked)) {
  test(`${name}: no answer takes longer or shorter for those who have an account`, async () => {
    const times = { member: [], nobody: [], other: [] }
    for (let round = 0; round < rounds; round++) {
      const key = `${name.replaceAll(' ', '-')}${round}@example.com`
      const made = await socket.send('POST', '/auth/v1/admin/users', { headers: socket.service, body: { email: `member-${key}`, password, email_confirm: true } })
      assert.equal(made.status, 200, made.text)
      // Each goes first, second and last equally often
      const kinds = Object.keys(times)
      for (let n = 0; n < 3; n++) {
        const kind = kinds[(round + (round % 2 ? 3 - n : n)) % 3]
        const began = performance.now()
        const answer = await socket.send('POST', `/auth/v1/${request('')[0]}`, { headers: socket.anon, body: request(`${kind}-${key}`)[1] })
        times[kind].push(performance.now() - began)
        assert.equal(answer.status, 200, answer.text)
      }
    }
    const differences = (a, b) => times[a].map((time, n) => time - times[b][n])
    const [found, chance] = [differences('member', 'nobody'), differences('other', 'nobody')]
    // How far the middle of so many differences strays by itself
    const stray = 1.5 * middle(chance.map((one) => Math.abs(one - middle(chance)))) * 1.25 / Math.sqrt(rounds)
    const says = `${middle(found).toFixed(1)} ms between them, ${middle(chance).toFixed(1)} ms between two without an account, ${stray.toFixed(1)} ms by chance, answers in ${middle(times.nobody).toFixed(0)} ms`
    if (process.env.SHOW) console.log(`${name}: ${says}`)
    assert.ok(Math.abs(middle(found)) < 5 + 0.03 * middle(times.nobody) + 4 * stray, says)
  })
}

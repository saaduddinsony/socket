// Access rules as apps write them. rules.json holds what each of them lets two people read, change and
// add on Postgres, where the database itself keeps to them. MySQL and MariaDB must give the same.
//   SOCKET_TEST_DB=postgres://… WRITE=1 node --test rules.test.mjs   writes that file anew
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { mysql, start } from './harness.mjs'

const file = new URL('rules/rules.json', import.meta.url)
const rules = JSON.parse(readFileSync(file, 'utf8'))
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
let socket, people
before(async () => {
  socket = await start()
  const made = await socket.sql(readFileSync(new URL('rules/schema.sql', import.meta.url), 'utf8'))
  assert.equal(made.status, 200, made.text)
  people = ids.map((sub) => socket.as(socket.sign({ sub, role: 'authenticated', email: 'ann@x.org', app_metadata: { role: 'admin', org: 'acme', teams: [1] } })))
})
after(() => socket.stop())

const outcome = async (rule) => {
  const made = await socket.sql(`drop policy if exists p on docs; create policy p on docs for all to authenticated using (${rule}) with check (${rule})`)
  if (made.status !== 200) return made.json.message
  const rows = ({ status, json }) => (status < 300 ? json.map(({ id }) => id).sort().join(' ') : `${status} ${json.code}`)
  const found = []
  for (const headers of people) {
    found.push(rows(await socket.send('GET', '/rest/v1/docs?select=id', { headers })))
    found.push(rows(await socket.send('PATCH', '/rest/v1/docs?id=gt.0&select=id', { headers: { ...headers, prefer: 'return=representation,tx=rollback' }, body: { title: 'd' } })))
    found.push(String((await socket.send('POST', '/rest/v1/docs', { headers: { ...headers, prefer: 'tx=rollback' }, body: { id: 9, team_id: 1, user_id: ids[0], org: 'acme', status: 'draft', is_public: true, tags: ['x'] } })).status))
  }
  return found.join(' | ')
}

for (const rule of Object.keys(rules)) {
  test(rule, async () => {
    const found = await outcome(rule)
    if (process.env.WRITE && !mysql) rules[rule] = found
    assert.equal(found, rules[rule])
  })
}
if (process.env.WRITE && !mysql) after(() => writeFileSync(file, JSON.stringify(rules, null, 2) + '\n'))

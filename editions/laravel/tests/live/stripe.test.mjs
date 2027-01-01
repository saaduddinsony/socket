// Stripe data in a project, against a stand-in for Stripe
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { mysql, start } from './harness.mjs'

const key = 'sk_test_abcdefghij0123456789'
const other = 'rk_live_zyxwvutsrq9876543210'
const secret = 'whsec_only_stripe_and_socket'
const at = '/api/platform/projects/default/integrations/stripe'
const site = 'https://app.example.com'
const hook = '/socket/v1/stripe/webhook'
let socket, boss, there, endpoints = [], made = 0, seen = [], down = false, slow = null

const now = Math.floor(Date.now() / 1000)
const store = {
  products: [{ id: 'prod_1', object: 'product', active: true, name: "Zoë's shop 🛍", metadata: {}, images: [], created: now - 50, default_price: { id: 'price_1', object: 'price' } }],
  prices: [{ id: 'price_1', object: 'price', unit_amount: 1999, unit_amount_decimal: '1999', currency: 'usd', product: 'prod_1', recurring: { interval: 'month' }, active: true, created: now - 50 }],
  customers: Array.from({ length: 230 }, (_, i) => ({ id: `cus_${String(i).padStart(4, '0')}`, object: 'customer', email: `c${i}@example.com`, name: i === 7 ? null : `Customer ${i}`, balance: i, created: now - i, metadata: { plan: i % 2 ? 'pro' : 'free' }, livemode: false })),
  subscriptions: [
    { id: 'sub_1', object: 'subscription', customer: 'cus_0001', status: 'active', created: now - 40, current_period_end: now + 1000, items: { object: 'list', has_more: true, url: '/v1/subscription_items', data: [{ id: 'si_1', object: 'subscription_item', quantity: 1, price: { id: 'price_1', object: 'price' } }] } },
    { id: 'sub_2', object: 'subscription', customer: 'cus_0002', status: 'canceled', created: now - 60, items: { object: 'list', has_more: false, data: [] } },
  ],
  'checkout/sessions': [{ id: 'cs_1', object: 'checkout.session', customer: 'cus_0001', amount_total: 1999, created: now - 30, line_items: { object: 'list', has_more: false, data: [{ id: 'li_1', object: 'item', amount_total: 1999, quantity: 1, price: { id: 'price_1' } }] } }],
  charges: [{ id: 'ch_1', object: 'charge', amount: 1999, currency: 'usd', customer: { id: 'cus_0001', object: 'customer' }, payment_intent: 'pi_1', status: 'succeeded', paid: true, refunded: false, created: now - 20, outcome: { risk_score: 12 } }],
  invoices: [], coupons: [], plans: [], subscription_schedules: [], setup_intents: [], payment_methods: [], payment_intents: [], tax_ids: [], credit_notes: [], disputes: [], 'radar/early_fraud_warnings': [], refunds: [],
}
const items = { sub_1: ['si_1', 'si_2'] }
const list = (all, url, size) => {
  const after_ = url.searchParams.get('starting_after')
  const from = after_ ? all.findIndex((one) => one.id === after_) + 1 : 0
  if (after_ && !from) return [400, { error: { code: 'resource_missing', param: 'starting_after', message: `No such object: '${after_}'` } }]
  return [200, { object: 'list', data: all.slice(from, from + size), has_more: from + size < all.length, url: url.pathname }]
}
const answer = (method, url, form) => {
  const path = url.pathname.slice(4)
  if (path === 'account') return [200, { id: 'acct_1', object: 'account', country: 'US', email: 'shop@example.com' }]
  if (path === 'webhook_endpoints' && method === 'GET') return [200, { object: 'list', data: endpoints.map(({ secret: _, ...one }) => one), has_more: false }]
  if (path === 'webhook_endpoints') {
    const one = { id: `we_${++made}`, object: 'webhook_endpoint', url: form.get('url'), status: 'enabled', enabled_events: form.getAll('enabled_events[]'), metadata: { managed_by: form.get('metadata[managed_by]') }, secret }
    endpoints.push(one)
    return [200, one]
  }
  const endpoint = /^webhook_endpoints\/(.+)$/.exec(path)?.[1]
  if (endpoint) {
    const one = endpoints.find((one) => one.id === endpoint)
    if (method === 'DELETE') endpoints = endpoints.filter((one) => one.id !== endpoint)
    return one ? [200, one] : [404, { error: { code: 'resource_missing', message: 'No such webhook endpoint' } }]
  }
  if (path === 'reviews') return [403, { error: { message: `The provided key '${key.slice(0, 12)}****6789' does not have the required permissions for this endpoint` } }]
  if (path === 'subscription_items') return list(items[url.searchParams.get('subscription')].map((id) => ({ id, object: 'subscription_item', quantity: 2, price: { id: 'price_1' } })), url, 100)
  if (store[path]) return list(path === 'subscriptions' && url.searchParams.get('status') !== 'all' ? store[path].filter((one) => one.status !== 'canceled') : store[path], url, Number(url.searchParams.get('limit')))
  const [, kind, id] = /^(.+)\/([^/]+)$/.exec(path) ?? []
  const one = store[kind]?.find((one) => one.id === id)
  return one ? [200, one] : [404, { error: { code: 'resource_missing', message: `No such ${kind}: '${id}'` } }]
}

const sql = async (query, status = 200) => {
  const reply = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } })
  assert.equal(reply.status, status === 200 ? reply.status < 300 ? reply.status : 200 : status, reply.text)
  return reply.json
}
const look = async () => (await boss.as('GET', at)).json
const comment = async () => {
  const all = []
  JSON.stringify((await boss.as('GET', '/api/platform/pg-meta/default/socket-schema')).json.sql, (_, value) => (typeof value === 'string' && all.push(value), value))
  return JSON.parse(all.join('\n').match(/comment on schema "?stripe"? is '(.*)'$/m)?.[1] ?? 'null')
}
const signed = (event, { with_ = secret, time = Math.floor(Date.now() / 1000) } = {}) => {
  const body = JSON.stringify(event)
  return { raw: true, body, headers: { 'content-type': 'application/json', 'stripe-signature': `t=${time},v0=00,v1=${createHmac('sha256', with_).update(`${time}.${body}`).digest('hex')}` } }
}
const event = (type, object) => socket.send('POST', hook, signed({ id: 'evt_1', object: 'event', type, created: now, data: { object } })).then((reply) => (assert.equal(reply.status, 200, reply.text), reply))
/** The page asks for the state every few seconds, and each time the copy goes on a little */
const copied = async () => {
  for (let tries = 0; tries < 60; tries++) {
    if (!(await look()).syncing) return
    await new Promise((done) => setTimeout(done, 250))
  }
  assert.fail(`The copy does not end: ${JSON.stringify(await sql('select * from stripe._sync_obj_runs order by priority'))}`)
}

before(async () => {
  there = createServer(async (request, reply) => {
    let text = ''
    for await (const part of request) text += part
    const url = new URL(request.url, 'http://x')
    seen.push(`${request.method} ${decodeURIComponent(request.url)}`)
    if (down && url.pathname.includes(down)) return reply.writeHead(503).end('')
    if (slow) await slow(url)
    const [status, body] = [`Bearer ${key}`, `Bearer ${other}`].includes(request.headers.authorization) ? answer(request.method, url, new URLSearchParams(text)) : [401, { error: { message: `Invalid API Key provided: ${request.headers.authorization.slice(7)}` } }]
    assert.equal(request.headers['stripe-version'], '2025-02-24.acacia')
    reply.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  process.env.SOCKET_STRIPE_URL = `http://localhost:${there.address().port}`
  socket = await start()
  boss = await socket.signIn()
  const path = join(socket.data, 'config.php')
  const text = readFileSync(path, 'utf8')
  const head = text.slice(0, text.indexOf('\n') + 1)
  writeFileSync(path, head + JSON.stringify({ ...JSON.parse(text.slice(head.length)), url: site }))
})
after(() => {
  there.close()
  socket.stop()
})

test('refuses a key that cannot work, and a schema that somebody else made', async () => {
  for (const [stripeSecretKey, why] of [['pk_test_abcdefghij', /publishable key/], ['hello', /starts with sk_live_/], [undefined, /starts with sk_live_/], ['sk_test_thiskeyiswrong000', /Invalid API Key provided: sk_\.\.\./]]) {
    const reply = await boss.as('POST', at, { body: { stripeSecretKey } })
    assert.equal(reply.status, 400, reply.text)
    assert.match(reply.json.message, why)
  }
  await sql('create schema stripe; create table stripe.mine (id int primary key)')
  const reply = await boss.as('POST', at, { body: { stripeSecretKey: key } })
  assert.equal(reply.status, 409, reply.text)
  assert.match(reply.json.message, /did not make/)
  assert.equal((await boss.as('DELETE', at)).status, 409)
  await sql('drop schema stripe cascade')
  assert.deepEqual(await look(), { connected: false, mode: null, webhook: 'off', webhookUrl: null, webhookProblem: null, syncing: false })
  assert.equal((await boss.as('POST', at, { body: { action: 'sync' } })).status, 409)
  assert.equal((await socket.send('POST', hook, signed({}))).status, 400)
})

test('copies everything, page by page, into the tables that Stripe Sync Engine makes', async () => {
  const reply = await boss.as('POST', at, { body: { stripeSecretKey: ` ${key} ` } })
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(reply.json, { connected: true, mode: 'test', webhook: 'on', webhookUrl: site + hook, webhookProblem: null, syncing: true })
  const said = await comment()
  assert.deepEqual([said.status, said.newVersion], ['installed', '1.0.31'])
  assert.equal(endpoints.length, 1)
  assert.equal(endpoints[0].enabled_events.length, 91)
  assert.ok(['charge.dispute.created', 'customer.subscription.updated', 'customer.tax_id.deleted', 'radar.early_fraud_warning.created', 'entitlements.active_entitlement_summary.updated', 'charge.refund.updated'].every((name) => endpoints[0].enabled_events.includes(name)))
  await copied()

  // What the page asks
  const [run] = await sql("SELECT started_at, closed_at, status FROM stripe.sync_runs WHERE status != 'pending' ORDER BY started_at DESC LIMIT 1;")
  assert.ok(run.closed_at)
  assert.equal(run.status, 'error')
  const states = await sql('select object, status, processed_count, error_message from stripe._sync_obj_runs order by priority')
  assert.deepEqual(states.filter((one) => one.status !== 'complete').map((one) => one.object), ['reviews'])
  assert.match(states.at(-1).error_message, /required permissions/)
  assert.ok(!states.at(-1).error_message.includes('abcde'))
  assert.equal(states.find((one) => one.object === 'customers').processed_count, 230)
  assert.ok(seen.includes('GET /v1/customers?limit=100&starting_after=cus_0199'))

  const [{ count, balance }] = await sql('select count(*)::int as count, sum(balance)::int as balance from stripe.customers')
  assert.deepEqual([count, balance], [230, 26335])
  const [customer] = await sql("select *, metadata->>'plan' as plan, _raw_data->>'email' as raw from stripe.customers where id = 'cus_0007'")
  assert.deepEqual([customer.email, customer.name, customer.balance, customer.livemode, customer.plan, customer.raw, customer._account_id, customer.deleted], ['c7@example.com', null, 7, false, 'pro', 'c7@example.com', 'acct_1', null])
  const [product] = await sql('select * from stripe.products')
  assert.deepEqual([product.name, product._raw_data.default_price.id, product.active, product.metadata, product.images], ["Zoë's shop 🛍", 'price_1', true, {}, []])
  const joined = await sql('select c.email, s.status, i.id as item, i.quantity, i.deleted from stripe.subscriptions s join stripe.customers c on c.id = s.customer left join stripe.subscription_items i on i.subscription = s.id order by s.id, i.id')
  assert.deepEqual(joined.map((row) => Object.values(row)), [['c1@example.com', 'active', 'si_1', 1, false], ['c1@example.com', 'active', 'si_2', 2, false], ['c2@example.com', 'canceled', null, null, null]])
  assert.deepEqual(await sql('select c.email, h.amount, h.outcome from stripe.charges h join stripe.customers c on c.id = h.customer'), [{ email: 'c1@example.com', amount: 1999, outcome: { risk_score: 12 } }])
  const [line] = await sql('select l.* from stripe.checkout_session_line_items l')
  assert.deepEqual([line.checkout_session, line.amount_total], ['cs_1', 1999])
  assert.equal((await sql('select id from stripe.accounts'))[0].id, 'acct_1')
})

test('nobody but the owner reads it, even where the schema is opened to the API', async () => {
  const opened = await boss.as('PATCH', '/api/platform/projects/default/config/postgrest', { body: { db_schema: 'public, stripe' } })
  assert.equal(opened.status, 200, opened.text)
  const user = await socket.user('reader@example.com')
  for (const headers of [socket.anon, user.headers]) {
    const reply = await socket.send('GET', '/rest/v1/customers?select=id&limit=1', { headers: { ...headers, 'accept-profile': 'stripe' } })
    assert.ok([401, 403].includes(reply.status), reply.text)
  }
  const reply = await socket.send('GET', '/rest/v1/customers?select=id&limit=1', { headers: { ...socket.service, 'accept-profile': 'stripe' } })
  assert.equal(reply.json?.length, 1, reply.text)
  await boss.as('PATCH', '/api/platform/projects/default/config/postgrest', { body: { db_schema: 'public' } })
  // The key and the signing secret are in no file as they are
  const files = readdirSync(socket.data, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => readFileSync(join(one.parentPath, one.name), 'latin1'))
  assert.ok(files.every((text) => !text.includes(key) && !text.includes(secret)))
})

test('believes only messages that Stripe signed', async () => {
  const body = { type: 'product.deleted', data: { object: store.products[0] } }
  for (const wrong of [signed(body, { with_: 'whsec_wrong' }), signed(body, { time: now - 400 }), signed(body, { time: now + 4000 }), { ...signed(body), headers: {} }, { ...signed(body), body: JSON.stringify({ ...body, more: 1 }) }]) {
    const reply = await socket.send('POST', hook, wrong)
    assert.deepEqual([reply.status, reply.json.message], [400, 'The signature is missing or wrong'])
  }
  assert.equal((await sql('select id from stripe.products')).length, 1)
  assert.ok((await socket.send('GET', hook)).status >= 400)
})

test('a message makes it read the object again, so the order of messages does not matter', async () => {
  const charge = store.charges[0]
  const before_ = { ...charge, status: 'pending', paid: false }
  Object.assign(charge, { refunded: true, amount_refunded: 1999 })
  await event('charge.refunded', charge)
  await event('charge.pending', before_)
  const [row] = await sql("select status, paid, refunded, amount_refunded from stripe.charges where id = 'ch_1'")
  assert.deepEqual(row, { status: 'succeeded', paid: true, refunded: true, amount_refunded: 1999 })

  // Of two that overlap, the one that read last counts
  let first = true
  slow = async (url) => {
    if (url.pathname === '/v1/customers/cus_0009' && first) {
      first = false
      const old = { ...store.customers[9] }
      store.customers[9] = { ...old, name: 'New' }
      await new Promise((done) => setTimeout(done, 600))
    }
  }
  await Promise.all([event('customer.updated', store.customers[9]), new Promise((done) => setTimeout(done, 200)).then(() => event('customer.updated', store.customers[9]))])
  slow = null
  assert.equal((await sql("select name from stripe.customers where id = 'cus_0009'"))[0].name, 'New')
})

test('what is deleted at Stripe is marked, or goes', async () => {
  const [customer] = store.customers.splice(5, 1)
  await event('customer.deleted', customer)
  assert.deepEqual((await sql(`select email, deleted from stripe.customers where id = '${customer.id}'`))[0], { email: customer.email, deleted: true })
  // One from before that comes after it changes nothing
  await event('customer.updated', customer)
  assert.equal((await sql(`select deleted from stripe.customers where id = '${customer.id}'`))[0].deleted, true)
  const product = { id: 'prod_2', object: 'product', name: 'Short-lived', active: true, created: now }
  store.products.push(product)
  await event('product.created', product)
  assert.equal((await sql('select id from stripe.products')).length, 2)
  store.products.pop()
  await event('product.deleted', product)
  assert.deepEqual((await sql('select id from stripe.products')).map((one) => one.id), ['prod_1'])

  items.sub_1 = ['si_1', 'si_3']
  await event('customer.subscription.updated', store.subscriptions[0])
  assert.deepEqual((await sql('select id, deleted from stripe.subscription_items order by id')).map((one) => Object.values(one)), [['si_1', false], ['si_2', true], ['si_3', false]])

  const summary = (...ids) => ({ object: 'entitlements.active_entitlement_summary', customer: 'cus_0001', livemode: false, entitlements: { object: 'list', data: ids.map((id) => ({ id, object: 'entitlements.active_entitlement', feature: { id: `feat_${id}` }, livemode: false, lookup_key: id })) } })
  await event('entitlements.active_entitlement_summary.updated', summary('ent_1', 'ent_2'))
  await event('entitlements.active_entitlement_summary.updated', summary('ent_2', 'ent_3'))
  assert.deepEqual((await sql('select id, feature, customer from stripe.active_entitlements order by id')).map((one) => Object.values(one)), [['ent_2', 'feat_ent_2', 'cus_0001'], ['ent_3', 'feat_ent_3', 'cus_0001']])
  // Nothing of ours
  await event('invoice.upcoming', { object: 'invoice', customer: 'cus_0001' })
  await event('something.new', { id: 'x_1', object: 'something' })
})

test('copies again when asked, and gives up on what Stripe does not answer for', async () => {
  store.charges.push({ ...store.charges[0], id: 'ch_2', amount: 5 })
  down = '/v1/invoices'
  const reply = await boss.as('POST', at, { body: { action: 'sync' } })
  assert.deepEqual([reply.status, reply.json.syncing], [200, true], reply.text)
  await copied()
  down = false
  const [run] = await sql('select status, error_message, error_count, total_objects from stripe.sync_runs order by started_at desc limit 1')
  assert.deepEqual([run.status, run.error_count, run.total_objects], ['error', 2, 19])
  assert.match(run.error_message, /Trying again within the hour/)
  assert.equal((await sql('select id from stripe.charges')).length, 2)
  assert.equal((await sql('select id from stripe.customers where deleted')).length, 1)
  // An hour later it starts by itself. Stripe switched the address off in the meantime, and is told again.
  endpoints[0].status = 'disabled'
  const cron = async () => assert.equal((await socket.send('GET', `/cron/${socket.config().cron_token}`)).status, 200)
  const runs = async () => (await sql('select count(*)::int as count from stripe._sync_runs'))[0].count
  const count = await runs()
  await cron()
  assert.equal(await runs(), count)
  await sql("update stripe._sync_runs set closed_at = now() - interval '61 minutes'")
  const old = endpoints[0].id
  await cron()
  assert.equal(await runs(), count + 1)
  assert.equal(endpoints.length, 1)
  assert.notEqual(endpoints[0].id, old)
  const [last] = await sql('select error_count, closed_at from stripe.sync_runs order by started_at desc limit 1')
  assert.ok(last.closed_at)
  // Only the reviews, which this key may not read. That is no reason to copy everything each hour.
  assert.equal(last.error_count, 1)
  await sql("update stripe._sync_runs set closed_at = now() - interval '61 minutes'")
  await cron()
  assert.equal(await runs(), count + 1)
})

test('another key goes on with the same tables', async () => {
  const reply = await boss.as('POST', at, { body: { stripeSecretKey: other } })
  assert.deepEqual([reply.status, reply.json.mode, reply.json.webhook], [200, 'live', 'on'], reply.text)
  assert.equal(endpoints.length, 1)
  await copied()
  assert.equal((await sql('select count(*)::int as count from stripe.customers'))[0].count, 230)
})

test('removing it takes the tables, the address at Stripe and the key', async () => {
  const reply = await boss.as('DELETE', at)
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.connected, false)
  assert.deepEqual(endpoints, [])
  assert.equal((await sql("select count(*)::int as count from information_schema.tables where table_schema = 'stripe'"))[0].count, 0)
  assert.equal(await comment(), null)
  assert.equal((await socket.send('POST', hook, signed({}))).status, 400)
  const audit = await boss.as('GET', '/api/platform/organizations/default-org-slug/audit')
  if (audit.status === 200) assert.ok(audit.text.includes('Stripe'))
})

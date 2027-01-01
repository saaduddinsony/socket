// Writes packages/core/resources/stripe.json: the columns that the tables of the schema "stripe" have.
// They come from the full edition's copy of Stripe's description of its resources (MIT), by the same rules
// as in the Stripe Sync Engine (Apache 2.0), so that an app finds the same tables in both editions.
//
//   node tools/stripe-fields.mjs
import fs from 'node:fs'

const spec = JSON.parse(fs.readFileSync(new URL('../../../frontend/apps/studio/lib/api/self-hosted/integrations/stripe/spec.json', import.meta.url)))
const schemas = spec.components.schemas
// The dashboard offers an update when the version in the database is not that of its own copy of the engine
const { dependencies } = JSON.parse(fs.readFileSync(new URL('../../../frontend/apps/studio/package.json', import.meta.url)))
// resource => table
const TABLES = {
  product: 'products', coupon: 'coupons', price: 'prices', plan: 'plans', customer: 'customers', subscription: 'subscriptions', subscription_item: 'subscription_items',
  subscription_schedule: 'subscription_schedules', invoice: 'invoices', charge: 'charges', setup_intent: 'setup_intents', payment_method: 'payment_methods',
  payment_intent: 'payment_intents', tax_id: 'tax_ids', credit_note: 'credit_notes', dispute: 'disputes', 'radar.early_fraud_warning': 'early_fraud_warnings', refund: 'refunds',
  'checkout.session': 'checkout_sessions', item: 'checkout_session_line_items', 'entitlements.active_entitlement': 'active_entitlements', 'entitlements.feature': 'features', review: 'reviews',
}
// What rows have beside the fields of the description
const MORE = {
  active_entitlements: { customer: 'text', object: 'text', feature: 'text', livemode: 'bool', lookup_key: 'text' },
  checkout_session_line_items: { checkout_session: 'text', amount_discount: 'int', amount_tax: 'int' },
  customers: { deleted: 'bool' },
  early_fraud_warnings: { payment_intent: 'text' },
  features: { object: 'text', name: 'text', lookup_key: 'text', active: 'bool', livemode: 'bool', metadata: 'json' },
  subscription_items: { deleted: 'bool', subscription: 'text' },
}
const KEPT = ['id', '_raw_data', '_last_synced_at', '_updated_at', '_account_id']

const follow = (schema) => (schema.$ref ? follow(schemas[schema.$ref.split('/').pop()]) : schema)
const join = (a, b) => (a === undefined || a === b ? b : a === 'json' || b === 'json' ? 'json' : [a, b].sort().join() === 'int,number' ? 'number' : 'text')

function kind(given) {
  const schema = follow(given)
  // An object that Stripe can send whole or as its ID. The column holds the ID.
  if (schema['x-expansionResources']) return 'text'
  const parts = schema.oneOf ?? schema.anyOf ?? schema.allOf
  if (parts?.length) return parts.map(kind).reduce(join, undefined)
  if (schema.type === 'boolean') return 'bool'
  if (schema.type === 'integer') return 'int'
  if (schema.type === 'number') return 'number'
  if (['array', 'object'].includes(schema.type) || schema.properties || schema.additionalProperties) return 'json'
  return 'text'
}

function fields(given, found = {}) {
  const schema = follow(given)
  for (const [name, value] of Object.entries(schema.properties ?? {})) found[name] = join(found[name], kind(value))
  for (const part of [schema.allOf, schema.oneOf, schema.anyOf].flat()) if (part) fields(part, found)
  return found
}

const tables = {}
for (const schema of Object.values(schemas)) {
  const table = TABLES[schema['x-resourceId']]
  if (!table) continue
  for (const [name, type] of Object.entries(fields(schema))) if (!KEPT.includes(name)) (tables[table] ??= {})[name] = join(tables[table][name], type)
}
const sorted = {}
for (const table of Object.values(TABLES).sort()) {
  const all = { ...MORE[table], ...tables[table] }
  sorted[table] = Object.fromEntries(Object.keys(all).sort().map((name) => [name, all[name]]))
}
fs.writeFileSync(new URL('../packages/core/resources/stripe.json', import.meta.url), `{"version": ${JSON.stringify(dependencies['stripe-experiment-sync'].replace(/[^\d.]/g, ''))}, "tables": {\n${Object.entries(sorted).map(([table, columns]) => `  ${JSON.stringify(table)}: ${JSON.stringify(columns)}`).join(',\n')}\n}}\n`)

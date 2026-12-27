// Makes lib/api/self-hosted/integrations/stripe/spec.json from Stripe's public API description.
//
// The Stripe Sync Engine reads that description to know which columns its tables get. Left
// alone it downloads all 3 MB of it from GitHub during the installation. Socket ships the few
// parts the engine reads: for every resource its fields with their types, and no texts. The
// tables are the same (spec.test.ts holds their fingerprint).
//
//   node scripts/shorten-stripe-spec.mjs spec3.json
//
// spec3.json: openapi/spec3.json of https://github.com/stripe/openapi (MIT license) at the last
// commit before the end of the API version's day, here 2020-08-27 (accadae467392d46f04ac1afca7b96e7d471c647).

import fs from 'node:fs'
import path from 'node:path'

const [source] = process.argv.slice(2)
if (!source) throw new Error('Give the path of spec3.json')
const spec = JSON.parse(fs.readFileSync(source, 'utf8'))
const schemas = spec.components.schemas

/** A field as the engine sees it: its type, whether it can be empty, whether it can be expanded */
function shorten(schema, depth = 0) {
  if (schema.$ref) {
    const target = schemas[schema.$ref.split('/').pop()]
    // Any object becomes a JSON column, whatever is in it
    if (target.properties || target.type === 'object') return { type: 'object' }
    if (depth > 8) throw new Error(`Too deep: ${schema.$ref}`)
    return shorten(target, depth + 1)
  }
  const short = {}
  for (const key of ['type', 'format', 'nullable', 'enum']) {
    if (schema[key] !== undefined && !(key === 'enum' && schema.type)) short[key] = schema[key]
  }
  if (schema['x-expansionResources']) short['x-expansionResources'] = {}
  if (schema.additionalProperties && !schema.type) short.type = 'object'
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[key]?.length) short[key] = schema[key].map((part) => shorten(part, depth + 1))
  }
  return short
}

/** A resource with its fields, following the parts some resources are put together from */
function shortenResource(schema) {
  if (schema.$ref) return shortenResource(schemas[schema.$ref.split('/').pop()])
  const short = { type: 'object' }
  if (schema.properties) {
    short.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([field, value]) => [field, shorten(value)])
    )
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[key]?.length) short[key] = schema[key].map(shortenResource)
  }
  return short
}

const kept = {}
for (const [name, schema] of Object.entries(schemas)) {
  if (typeof schema['x-resourceId'] !== 'string') continue
  kept[name] = { 'x-resourceId': schema['x-resourceId'], ...shortenResource(schema) }
}

const target = path.resolve('lib/api/self-hosted/integrations/stripe/spec.json')
fs.writeFileSync(
  target,
  JSON.stringify({
    openapi: spec.openapi,
    info: {
      title: "The fields of Stripe's resources, shortened by scripts/shorten-stripe-spec.mjs",
      version: spec.info.version,
      license: { name: 'MIT', url: 'https://github.com/stripe/openapi/blob/master/LICENSE' },
    },
    components: { schemas: kept },
  }) + '\n'
)
console.log(`${Object.keys(kept).length} resources, ${fs.statSync(target).size} bytes`)

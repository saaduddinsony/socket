// What the install says it can do. A test that needs something the install
// does not offer is reported as "not offered", never as a failure.

import { call } from './clients.mjs'
import { editionLabel } from './env.mjs'

// An install from before the capabilities document: the full edition as it
// was first released. The suite still runs against it.
const BEFORE_CAPABILITIES = {
  contract: '0',
  edition: editionLabel || 'full',
  version: 'unknown',
  features: {
    'rest': 'native',
    'rest.rpc': 'native',
    'rest.embedding': 'native',
    'auth.password': 'native',
    'auth.admin': 'native',
    'auth.magic_link': 'native',
    'storage': 'native',
    'storage.signed_urls': 'native',
    'storage.policies': 'native',
    'storage.image_transform': 'native',
    'realtime.broadcast': 'native',
    'realtime.presence': 'native',
    'realtime.postgres_changes': 'native',
    'database.sql_functions': 'native',
  },
}

let cached

export async function capabilities() {
  if (cached) return cached
  const answer = await call('/socket/v1/capabilities')
  if (answer.status === 200 && answer.json?.features) {
    const features = {}
    for (const [id, value] of Object.entries(answer.json.features)) {
      features[id] = typeof value === 'string' ? value : value?.status
    }
    cached = { ...answer.json, features, documented: true }
  } else {
    cached = { ...BEFORE_CAPABILITIES, documented: false }
  }
  return cached
}

const WORKING = new Set(['native', 'emulated'])

export async function offers(feature) {
  const { features } = await capabilities()
  return WORKING.has(features[feature])
}

/** Skips the running test when the install does not offer one of the features. */
export async function requires(context, ...features) {
  for (const feature of features) {
    if (!(await offers(feature))) context.skip(`not offered: ${feature}`)
  }
}

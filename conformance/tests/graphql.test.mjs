import { describe, expect, test } from 'vitest'

import { anonKey, url } from '../src/env.mjs'

// GraphQL is served by the database's pg_graphql extension through the Data API. It answers
// once the graphql_public schema is exposed (Data API settings in the dashboard). Until
// then the install must say so, not answer 404 or 500.
const ask = (headers = {}) =>
  fetch(`${url}/graphql/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query: '{ __typename }' }),
  })

describe('graphql', () => {
  test('refuses a request without a key', async () => {
    const response = await ask()
    expect(response.status).toBe(401)
  })

  test('answers a query, or says that the schema is not exposed', async () => {
    const response = await ask({ apikey: anonKey, Authorization: `Bearer ${anonKey}` })
    const body = await response.json()
    if (response.ok) {
      expect(body.data.__typename).toBe('Query')
    } else {
      expect(response.status).toBeLessThan(500)
      expect(body.code).toBe('PGRST106')
    }
  })
})

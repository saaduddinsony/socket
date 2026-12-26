import { createClient, type SupabaseClient } from '@supabase/supabase-js'

import { currentStack } from './project-stack'

const clients = new Map<string, SupabaseClient>()

/** A service-role client for the project of the current request. */
export function stackClient(): SupabaseClient {
  const stack = currentStack()
  const key = `${stack.apiUrl}\n${stack.serviceKey}`
  let client = clients.get(key)
  if (!client) {
    client = createClient(stack.apiUrl, stack.serviceKey)
    clients.set(key, client)
  }
  return client
}

/**
 * Looks like one client and always talks to the current request's project.
 * For modules that keep their client in a constant.
 */
export const stackSupabase = new Proxy({} as SupabaseClient, {
  get(_target, property) {
    const client = stackClient() as any
    const value = client[property]
    return typeof value === 'function' ? value.bind(client) : value
  },
})

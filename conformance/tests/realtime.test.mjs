import { afterAll, describe, expect, test } from 'vitest'

import { capabilities, requires } from '../src/capabilities.mjs'
import { anonClient, createUser, deleteUser, serviceClient } from '../src/clients.mjs'
import { anonKey, url } from '../src/env.mjs'

const admin = serviceClient()
const clients = []

function client() {
  const made = anonClient()
  clients.push(made)
  return made
}

function subscribed(channel) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The channel never subscribed')), 15_000)
    channel.subscribe((status, error) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timer)
        resolve()
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timer)
        reject(new Error(`The channel answered ${status}: ${error?.message ?? ''}`))
      }
    })
  })
}

function waitFor(register, what, ms = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Nothing arrived: ${what}`)), ms)
    register((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

afterAll(async () => {
  for (const made of clients) await made.removeAllChannels()
  await admin.from('conf_events').delete().gte('id', 0)
})

describe('realtime', () => {
  test('a broadcast reaches another client on the same channel', async (context) => {
    await requires(context, 'realtime.broadcast')
    const name = `conf-broadcast-${Date.now()}`
    const listener = client().channel(name)
    const received = waitFor(
      (done) => listener.on('broadcast', { event: 'ping' }, (message) => done(message)),
      'the broadcast'
    )
    await subscribed(listener)

    const sender = client().channel(name)
    await subscribed(sender)
    const sent = await sender.send({ type: 'broadcast', event: 'ping', payload: { n: 7 } })
    expect(sent).toBe('ok')
    expect((await received).payload).toEqual({ n: 7 })
  })

  test('a broadcast does not come back to its sender unless asked', async (context) => {
    await requires(context, 'realtime.broadcast')
    const name = `conf-self-${Date.now()}`
    const quiet = client().channel(name)
    let echoed = false
    quiet.on('broadcast', { event: 'ping' }, () => (echoed = true))
    await subscribed(quiet)
    await quiet.send({ type: 'broadcast', event: 'ping', payload: {} })

    const loud = client().channel(`${name}-self`, { config: { broadcast: { self: true } } })
    const received = waitFor(
      (done) => loud.on('broadcast', { event: 'ping' }, done),
      'the sender’s own broadcast'
    )
    await subscribed(loud)
    await loud.send({ type: 'broadcast', event: 'ping', payload: { own: true } })
    expect((await received).payload).toEqual({ own: true })
    expect(echoed).toBe(false)
  })

  test('presence shows who is on a channel', async (context) => {
    await requires(context, 'realtime.presence')
    const name = `conf-presence-${Date.now()}`
    const watcher = client().channel(name)
    const joined = waitFor(
      (done) =>
        watcher.on('presence', { event: 'join' }, ({ newPresences }) => {
          const found = newPresences.find((presence) => presence.name === 'second')
          if (found) done(found)
        }),
      'the second client joining'
    )
    await subscribed(watcher)

    const second = client().channel(name)
    await subscribed(second)
    expect(await second.track({ name: 'second' })).toBe('ok')
    expect((await joined).name).toBe('second')
    const state = Object.values(watcher.presenceState()).flat()
    expect(state.map((presence) => presence.name)).toContain('second')
  })

  test('a change to a table reaches a client that may read it', async (context) => {
    await requires(context, 'realtime.postgres_changes')
    const channel = client().channel(`conf-changes-${Date.now()}`)
    const inserted = waitFor(
      (done) =>
        channel.on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'conf_events' },
          done
        ),
      'the inserted row'
    )
    await subscribed(channel)

    // The service starts reading changes for a new subscriber a moment after it
    // subscribes, so a row is written every two seconds until one is announced.
    let arrived = false
    inserted.then(() => (arrived = true)).catch(() => {})
    for (let attempt = 0; attempt < 7 && !arrived; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      if (arrived) break
      const { error } = await admin.from('conf_events').insert({ label: 'hello realtime' })
      expect(error).toBeNull()
    }
    const change = await inserted
    expect(change.eventType).toBe('INSERT')
    expect(change.table).toBe('conf_events')
    expect(change.new.label).toBe('hello realtime')
  })

  // Replay: a message sent with `persist` is kept, and a client that joins the private
  // channel later, or reconnects, gets it. The fixture lets signed-in users join, send
  // and store on channels named conf-replay-..., and not store on conf-nostore-...
  describe('replay', () => {
    const users = []
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    async function replayOffered(context) {
      await requires(context, 'realtime.broadcast')
      // An install that lists the feature and does not have it is not a failure
      const { features } = await capabilities()
      if (
        'realtime.replay' in features &&
        !['native', 'emulated'].includes(features['realtime.replay'])
      ) {
        context.skip('not offered: realtime.replay')
      }
    }

    async function user() {
      const made = await createUser('replay')
      users.push(made)
      clients.push(made.client)
      return made.client
    }

    /** Joins with replay and returns what arrived in the two seconds after. */
    async function replayed(joiner, name, replay) {
      const got = []
      const channel = joiner.channel(name, {
        config: { private: true, broadcast: { replay } },
      })
      channel.on('broadcast', { event: 'note' }, (message) => got.push(message))
      await subscribed(channel)
      await pause(2000)
      return got
    }

    afterAll(async () => {
      for (const made of users) await deleteUser(made.id)
    })

    test('a client that joins later gets the stored messages it missed, oldest first', async (context) => {
      await replayOffered(context)
      const name = `conf-replay-${Date.now()}`
      const since = Date.now() - 1000
      const sender = (await user()).channel(name, {
        config: { private: true, broadcast: { ack: true } },
      })
      await subscribed(sender)
      for (const n of [1, 2, 3]) {
        const sent = await sender.send({
          type: 'broadcast',
          event: 'note',
          payload: { n },
          persist: true,
        })
        expect(sent).toBe('ok')
      }
      // Sent without persist: delivered to whoever is there, and gone
      expect(
        await sender.send({
          type: 'broadcast',
          event: 'note',
          payload: { n: 'live only' },
        })
      ).toBe('ok')

      const got = await replayed(await user(), name, { since, limit: 100 })
      expect(got.map((message) => message.payload.n)).toEqual([1, 2, 3])
      expect(got.every((message) => message.meta?.replayed === true)).toBe(true)

      // The limit returns the most recent ones
      const last = await replayed(await user(), name, { since, limit: 2 })
      expect(last.map((message) => message.payload.n)).toEqual([2, 3])
    })

    test('a message stored for a short time is not replayed after it', async (context) => {
      await replayOffered(context)
      const name = `conf-replay-ttl-${Date.now()}`
      const since = Date.now() - 1000
      const sender = (await user()).channel(name, {
        config: { private: true, broadcast: { ack: true } },
      })
      await subscribed(sender)
      expect(
        await sender.send({
          type: 'broadcast',
          event: 'note',
          payload: { n: 'short' },
          persist: { ttl: 1 },
        })
      ).toBe('ok')
      expect(
        await sender.send({
          type: 'broadcast',
          event: 'note',
          payload: { n: 'long' },
          persist: { ttl: 600 },
        })
      ).toBe('ok')
      await pause(2500)
      const got = await replayed(await user(), name, { since })
      expect(got.map((message) => message.payload.n)).toEqual(['long'])
    })

    test('a message sent over HTTP with persist is replayed too', async (context) => {
      await replayOffered(context)
      const name = `conf-replay-http-${Date.now()}`
      const since = Date.now() - 1000
      const sender = (await user()).channel(name, {
        config: { private: true },
      })
      const sent = await sender.httpSend('note', { n: 'over http' }, { persist: true })
      expect(sent.success).toBe(true)
      // Over HTTP the message is stored in the background
      await pause(1500)
      const got = await replayed(await user(), name, { since })
      expect(got.map((message) => message.payload.n)).toEqual(['over http'])
    })

    test('a sender who may send but not store is told so, and nothing is kept', async (context) => {
      await replayOffered(context)
      const name = `conf-nostore-${Date.now()}`
      const since = Date.now() - 1000
      const sender = (await user()).channel(name, {
        config: { private: true, broadcast: { ack: true } },
      })
      await subscribed(sender)
      const sent = await sender.send({
        type: 'broadcast',
        event: 'note',
        payload: { n: 1 },
        persist: true,
      })
      expect(sent).toBe('persistence_unauthorized')
      const got = await replayed(await user(), name, { since })
      expect(got).toEqual([])
    })

    test('replay is refused on a public channel', async (context) => {
      await replayOffered(context)
      const channel = client().channel(`conf-replay-public-${Date.now()}`, {
        config: { broadcast: { replay: { since: Date.now() - 1000 } } },
      })
      await expect(subscribed(channel)).rejects.toThrow(/private/)
    })

    test('a visitor who is not signed in cannot replay a private channel', async (context) => {
      await replayOffered(context)
      const channel = client().channel(`conf-replay-anon-${Date.now()}`, {
        config: {
          private: true,
          broadcast: { replay: { since: Date.now() - 1000 } },
        },
      })
      await expect(subscribed(channel)).rejects.toThrow()
    })
  })

  // Realtime's own settings are for the server's owner. A visitor's key and a
  // signed-in user's token send messages and nothing else.
  describe('management routes', () => {
    const origin = new URL(url).origin
    const call = async (path, token, init = {}) => {
      const response = await fetch(`${origin}/realtime/v1/api${path}`, {
        ...init,
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      })
      await response.arrayBuffer()
      return response.status
    }
    const REFUSED = [401, 403, 404]

    test('the settings refuse the anon key and a signed-in user', async (context) => {
      await requires(context, 'realtime.broadcast')
      const user = await createUser('realtime')
      try {
        for (const token of [anonKey, user.session.access_token]) {
          expect(REFUSED).toContain(await call('/tenants', token))
          expect(REFUSED).toContain(await call('/tenants/realtime-dev', token))
          expect(REFUSED).toContain(
            await call('/tenants/realtime-dev', token, {
              method: 'PUT',
              body: JSON.stringify({ tenant: { max_concurrent_users: 200 } }),
            })
          )
          expect(REFUSED).toContain(
            await call('/tenants/conformance-none', token, { method: 'DELETE' })
          )
        }
      } finally {
        await deleteUser(user.id)
      }
    })

    test('a message can still be sent over HTTP with the anon key', async (context) => {
      await requires(context, 'realtime.broadcast')
      const status = await call('/broadcast', anonKey, {
        method: 'POST',
        body: JSON.stringify({ messages: [{ topic: 'conf-http', event: 'ping', payload: {} }] }),
      })
      expect(status).toBe(202)
    })
  })
})

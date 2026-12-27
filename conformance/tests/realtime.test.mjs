import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers, requires } from '../src/capabilities.mjs'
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

  // A client that joins a private channel late gets the messages it missed
  describe('replay', () => {
    let user
    const name = (label) => `conf-replay-${label}-${Date.now()}`
    const replayable = (more) => ({ since: Date.now() - 60_000, limit: 25, ...more })

    beforeAll(async () => {
      if (!(await offers('realtime.replay'))) return
      user = await createUser('replay')
      clients.push(user.client)
    })
    afterAll(async () => deleteUser(user?.id))

    async function sender(topic) {
      const channel = user.client.channel(topic, {
        config: { private: true, broadcast: { ack: true } },
      })
      await subscribed(channel)
      return (body, persist) =>
        channel.send({ type: 'broadcast', event: 'note', payload: { body }, persist })
    }

    /** What a client that joins now is sent within two seconds */
    async function replayed(topic, replay = replayable()) {
      const late = client()
      await late.realtime.setAuth(user.session.access_token)
      const channel = late.channel(topic, { config: { private: true, broadcast: { replay } } })
      const messages = []
      channel.on('broadcast', { event: 'note' }, (message) => messages.push(message))
      await subscribed(channel)
      await new Promise((resolve) => setTimeout(resolve, 2000))
      await late.removeAllChannels()
      return messages
    }
    const bodies = (messages) => messages.map((message) => message.payload.body)

    test('a client that joins late gets the messages that were stored', async (context) => {
      await requires(context, 'realtime.replay')
      const topic = name('late')
      const send = await sender(topic)
      expect(await send('stored', true)).toBe('ok')
      expect(await send('not stored')).toBe('ok')

      const messages = await replayed(topic)
      expect(bodies(messages)).toEqual(['stored'])
      expect(messages[0].meta.replayed).toBe(true)
    })

    test('replay sends the newest messages, oldest first', async (context) => {
      await requires(context, 'realtime.replay')
      const topic = name('limit')
      const send = await sender(topic)
      for (const body of ['one', 'two', 'three']) expect(await send(body, true)).toBe('ok')
      expect(bodies(await replayed(topic, replayable({ limit: 2 })))).toEqual(['two', 'three'])
      expect(bodies(await replayed(topic, replayable({ since: Date.now() + 5000 })))).toEqual([])
    })

    test('a message is not replayed after its time is up', async (context) => {
      await requires(context, 'realtime.replay')
      const topic = name('expiry')
      const send = await sender(topic)
      expect(await send('short', { ttl: 1 })).toBe('ok')
      expect(await send('long', { ttl: 600 })).toBe('ok')
      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(bodies(await replayed(topic))).toEqual(['long'])
    })

    test('a user who may only send does not store', async (context) => {
      await requires(context, 'realtime.replay')
      const topic = name('read')
      const send = await sender(topic)
      expect(await send('refused', true)).not.toBe('ok')
      expect(await replayed(topic)).toEqual([])
    })

    test('messages from the database are replayed', async (context) => {
      await requires(context, 'realtime.replay')
      const topic = name('read')
      const { error } = await admin.rpc('conf_replay_from_database', { topic, body: 'trigger' })
      expect(error).toBeNull()
      expect(bodies(await replayed(topic))).toEqual(['trigger'])
    })

    test('a visitor cannot join a channel that is for signed-in users', async (context) => {
      await requires(context, 'realtime.replay')
      const channel = client().channel(name('visitor'), {
        config: { private: true, broadcast: { replay: replayable() } },
      })
      await expect(subscribed(channel)).rejects.toThrow(/CHANNEL_ERROR|TIMED_OUT/)
    })
  })

  // Realtime's own settings are for the server's owner. A visitor's key and a
  // signed-in user's token send messages and nothing else.
  describe('management routes', () => {
    // The project's own address: for a project with its own stack it ends in /projects/<ref>
    const base = url.replace(/\/+$/, '')
    const call = async (path, token, init = {}) => {
      const response = await fetch(`${base}/realtime/v1/api${path}`, {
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

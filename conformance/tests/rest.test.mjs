import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { requires } from '../src/capabilities.mjs'
import { anonClient, call, createUser, deleteUser, serviceClient } from '../src/clients.mjs'
import { serviceKey } from '../src/env.mjs'

const anon = anonClient()
const service = serviceClient()

describe('rest: reading', () => {
  test('select returns every row a policy allows', async () => {
    const { data, error } = await anon.from('conf_books').select('*')
    expect(error).toBeNull()
    expect(data).toHaveLength(6)
    expect(data[0]).toMatchObject({ id: 1, title: 'The Dispossessed', pages: 387, in_print: true })
  })

  test('select returns only the named columns', async () => {
    const { data, error } = await anon.from('conf_books').select('id,title').eq('id', 3)
    expect(error).toBeNull()
    expect(data).toEqual([{ id: 3, title: 'Solaris' }])
  })

  test('columns can be renamed in the answer', async () => {
    const { data, error } = await anon.from('conf_books').select('name:title').eq('id', 3)
    expect(error).toBeNull()
    expect(data).toEqual([{ name: 'Solaris' }])
  })

  test('typed values come back as JSON types', async () => {
    const { data, error } = await anon
      .from('conf_books')
      .select('pages,in_print,tags,meta,published')
      .eq('id', 1)
      .single()
    expect(error).toBeNull()
    expect(data).toEqual({
      pages: 387,
      in_print: true,
      tags: ['utopia', 'classic'],
      meta: { award: 'Hugo', rating: 4.2 },
      published: '1974-05-01',
    })
  })

  test.each([
    ['eq', (q) => q.eq('pages', 204), [3]],
    ['neq', (q) => q.neq('author_id', 1), [3, 4, 5, 6]],
    ['gt', (q) => q.gt('pages', 345), [1]],
    ['gte', (q) => q.gte('pages', 345), [1, 6]],
    ['lt', (q) => q.lt('pages', 264), [3]],
    ['lte', (q) => q.lte('pages', 264), [3, 5]],
    ['like', (q) => q.like('title', 'The %'), [1, 2, 4]],
    ['ilike', (q) => q.ilike('title', '%OF%'), [2, 6]],
    ['in', (q) => q.in('id', [2, 5, 99]), [2, 5]],
    ['is true', (q) => q.is('in_print', false), [4]],
    ['not', (q) => q.not('author_id', 'eq', 1), [3, 4, 5, 6]],
    ['or', (q) => q.or('pages.lt.210,pages.gt.380'), [1, 3]],
    ['two filters are joined with and', (q) => q.eq('author_id', 2).eq('in_print', true), [3]],
    ['date range', (q) => q.gte('published', '1970-01-01').lt('published', '1980-01-01'), [1, 5]],
    ['array contains', (q) => q.contains('tags', ['classic']), [1, 2, 3]],
    ['array overlaps', (q) => q.overlaps('tags', ['robots', 'dystopia']), [4, 6]],
    ['json field', (q) => q.eq('meta->>award', 'Hugo'), [1]],
    ['json contains', (q) => q.contains('meta', { rating: 4.3 }), [4, 5]],
  ])('filter: %s', async (_name, apply, ids) => {
    const { data, error } = await apply(anon.from('conf_books').select('id')).order('id')
    expect(error).toBeNull()
    expect(data.map((row) => row.id)).toEqual(ids)
  })

  test('is null finds empty values', async () => {
    const { data, error } = await anon.from('conf_authors').select('name').is('country', null)
    expect(error).toBeNull()
    expect(data).toEqual([{ name: 'Nobody Yet' }])
  })

  test('order sorts by one column and then another', async () => {
    const { data, error } = await anon
      .from('conf_books')
      .select('id')
      .order('author_id', { ascending: false })
      .order('pages', { ascending: true })
    expect(error).toBeNull()
    expect(data.map((row) => row.id)).toEqual([5, 6, 3, 4, 2, 1])
  })

  test('limit and range return a page', async () => {
    const first = await anon.from('conf_books').select('id').order('id').limit(2)
    expect(first.data.map((row) => row.id)).toEqual([1, 2])
    const page = await anon.from('conf_books').select('id').order('id').range(2, 4)
    expect(page.error).toBeNull()
    expect(page.data.map((row) => row.id)).toEqual([3, 4, 5])
  })

  test('count: exact reports the total beside a page', async () => {
    const { data, count, error } = await anon
      .from('conf_books')
      .select('id', { count: 'exact' })
      .order('id')
      .range(0, 1)
    expect(error).toBeNull()
    expect(data).toHaveLength(2)
    expect(count).toBe(6)
  })

  test('head: true counts without returning rows', async () => {
    const { data, count, error } = await anon
      .from('conf_books')
      .select('*', { count: 'exact', head: true })
      .eq('author_id', 1)
    expect(error).toBeNull()
    expect(data).toBeNull()
    expect(count).toBe(2)
  })

  test('single returns one object, and an error when there is not exactly one', async () => {
    const one = await anon.from('conf_books').select('title').eq('id', 5).single()
    expect(one.data).toEqual({ title: 'Kindred' })
    const none = await anon.from('conf_books').select('title').eq('id', 999).single()
    expect(none.data).toBeNull()
    expect(none.error.code).toBe('PGRST116')
    expect(none.status).toBe(406)
  })

  test('maybeSingle returns null when there is no row', async () => {
    const { data, error } = await anon.from('conf_books').select('title').eq('id', 999).maybeSingle()
    expect(error).toBeNull()
    expect(data).toBeNull()
  })

  test('csv returns the rows as text', async () => {
    const { data, error } = await anon.from('conf_authors').select('id,country').eq('id', 2).csv()
    expect(error).toBeNull()
    expect(data.trim().split('\n')).toEqual(['id,country', '2,PL'])
  })

  test('an unknown table answers 404 with a code', async () => {
    const { data, error, status } = await anon.from('conf_no_such_table').select('*')
    expect(data).toBeNull()
    expect(status).toBe(404)
    expect(error.code).toBe('PGRST205')
  })

  test('an unknown column answers 400 with a code', async () => {
    const { error, status } = await anon.from('conf_books').select('no_such_column')
    expect(status).toBe(400)
    expect(error.code).toBe('42703')
  })
})

describe('rest: related tables', () => {
  test('a row carries its parent', async (context) => {
    await requires(context, 'rest.embedding')
    const { data, error } = await anon
      .from('conf_books')
      .select('title, conf_authors(name, country)')
      .eq('id', 3)
      .single()
    expect(error).toBeNull()
    expect(data).toEqual({ title: 'Solaris', conf_authors: { name: 'Stanisław Lem', country: 'PL' } })
  })

  test('a row carries its children', async (context) => {
    await requires(context, 'rest.embedding')
    const { data, error } = await anon
      .from('conf_authors')
      .select('name, conf_books(title)')
      .eq('id', 3)
      .order('id', { referencedTable: 'conf_books' })
      .single()
    expect(error).toBeNull()
    expect(data).toEqual({
      name: 'Octavia E. Butler',
      conf_books: [{ title: 'Kindred' }, { title: 'Parable of the Sower' }],
    })
  })

  test('an inner join filters the parents by their children', async (context) => {
    await requires(context, 'rest.embedding')
    const { data, error } = await anon
      .from('conf_authors')
      .select('name, conf_books!inner(title)')
      .eq('conf_books.in_print', false)
    expect(error).toBeNull()
    expect(data).toEqual([{ name: 'Stanisław Lem', conf_books: [{ title: 'The Cyberiad' }] }])
  })
})

describe('rest: writing', () => {
  const made = []
  afterAll(async () => {
    await service.from('conf_authors').delete().gte('id', 100)
  })

  test('insert returns the new row when asked', async () => {
    const { data, error, status } = await service
      .from('conf_authors')
      .insert({ name: 'Conf Writer One', country: 'BD' })
      .select()
      .single()
    expect(error).toBeNull()
    expect(status).toBe(201)
    expect(data).toMatchObject({ name: 'Conf Writer One', country: 'BD' })
    expect(typeof data.id).toBe('number')
    made.push(data.id)
  })

  test('insert without select returns nothing', async () => {
    const { data, error, status } = await service
      .from('conf_authors')
      .insert({ name: 'Conf Writer Two' })
    expect(error).toBeNull()
    expect(status).toBe(201)
    expect(data).toBeNull()
  })

  test('insert takes several rows at once', async () => {
    const { data, error } = await service
      .from('conf_authors')
      .insert([{ name: 'Conf Writer Three' }, { name: 'Conf Writer Four' }])
      .select('name')
    expect(error).toBeNull()
    expect(data.map((row) => row.name).sort()).toEqual(['Conf Writer Four', 'Conf Writer Three'])
  })

  test('update changes the rows that match and returns them', async () => {
    const { data, error } = await service
      .from('conf_authors')
      .update({ country: 'NP' })
      .eq('id', made[0])
      .select('id,country')
    expect(error).toBeNull()
    expect(data).toEqual([{ id: made[0], country: 'NP' }])
  })

  test('upsert updates the row that is already there', async () => {
    const { data, error } = await service
      .from('conf_authors')
      .upsert({ name: 'Conf Writer One', country: 'LK' }, { onConflict: 'name' })
      .select('id,country')
    expect(error).toBeNull()
    expect(data).toEqual([{ id: made[0], country: 'LK' }])
  })

  test('upsert with ignoreDuplicates leaves the row alone', async () => {
    const { data, error } = await service
      .from('conf_authors')
      .upsert({ name: 'Conf Writer One', country: 'XX' }, { onConflict: 'name', ignoreDuplicates: true })
      .select('id')
    expect(error).toBeNull()
    expect(data).toEqual([])
    const check = await service.from('conf_authors').select('country').eq('id', made[0]).single()
    expect(check.data.country).toBe('LK')
  })

  test('delete removes the rows that match and returns them', async () => {
    const { data, error } = await service
      .from('conf_authors')
      .delete()
      .eq('id', made[0])
      .select('id')
    expect(error).toBeNull()
    expect(data).toEqual([{ id: made[0] }])
    const check = await service.from('conf_authors').select('id').eq('id', made[0])
    expect(check.data).toEqual([])
  })

  test('a duplicate value answers 409 with code 23505', async () => {
    const { error, status } = await service.from('conf_authors').insert({ name: 'Solaris-dup' })
    expect(error).toBeNull()
    const again = await service.from('conf_authors').insert({ name: 'Solaris-dup' })
    expect(again.status).toBe(409)
    expect(again.error.code).toBe('23505')
    expect(status).toBe(201)
  })

  test('a missing required value answers 400 with code 23502', async () => {
    const { error, status } = await service.from('conf_authors').insert({ country: 'US' })
    expect(status).toBe(400)
    expect(error.code).toBe('23502')
  })

  test('a row that breaks a check answers 400 with code 23514', async () => {
    const { error, status } = await service
      .from('conf_books')
      .insert({ author_id: 1, title: 'Empty', pages: 0 })
    expect(status).toBe(400)
    expect(error.code).toBe('23514')
  })

  test('a row that points at a missing parent answers 409 with code 23503', async () => {
    const { error, status } = await service
      .from('conf_books')
      .insert({ author_id: 987654, title: 'Orphan', pages: 10 })
    expect(status).toBe(409)
    expect(error.code).toBe('23503')
  })
})

describe('rest: row security', () => {
  let alice
  let bob
  beforeAll(async () => {
    alice = await createUser('alice')
    bob = await createUser('bob')
  })
  afterAll(async () => {
    await deleteUser(alice?.id)
    await deleteUser(bob?.id)
  })

  test('a table with row security and no policy shows a visitor no rows', async () => {
    const { data, error } = await anon.from('conf_private').select('*')
    expect(error).toBeNull()
    expect(data).toEqual([])
  })

  test('the service key passes row security', async () => {
    const { data, error } = await service.from('conf_private').select('secret')
    expect(error).toBeNull()
    expect(data).toEqual([{ secret: 'only the service key reads this' }])
  })

  test('a visitor cannot write to a read-only table', async () => {
    const { error, status } = await anon.from('conf_authors').insert({ name: 'Intruder' })
    expect([401, 403]).toContain(status)
    expect(error.code).toBe('42501')
    const check = await service.from('conf_authors').select('id').eq('name', 'Intruder')
    expect(check.data).toEqual([])
  })

  test('a signed-in user writes rows that become their own', async () => {
    const { data, error } = await alice.client
      .from('conf_notes')
      .insert({ body: 'alice 1' })
      .select()
      .single()
    expect(error).toBeNull()
    expect(data.owner).toBe(alice.id)
  })

  test('a signed-in user reads only their own rows', async () => {
    await bob.client.from('conf_notes').insert({ body: 'bob 1' })
    const mine = await alice.client.from('conf_notes').select('body')
    expect(mine.error).toBeNull()
    expect(mine.data).toEqual([{ body: 'alice 1' }])
    const all = await service.from('conf_notes').select('body').order('body')
    expect(all.data.map((row) => row.body)).toEqual(['alice 1', 'bob 1'])
  })

  test('a signed-in user cannot write a row for someone else', async () => {
    const { error, status } = await alice.client
      .from('conf_notes')
      .insert({ body: 'forged', owner: bob.id })
    expect(status).toBe(403)
    expect(error.code).toBe('42501')
  })

  test('update and delete touch only the rows a user owns', async () => {
    const update = await alice.client
      .from('conf_notes')
      .update({ body: 'changed by alice' })
      .neq('body', '')
      .select('body')
    expect(update.error).toBeNull()
    expect(update.data).toEqual([{ body: 'changed by alice' }])

    const removed = await alice.client.from('conf_notes').delete().neq('body', '').select('id')
    expect(removed.data).toHaveLength(1)
    const left = await service.from('conf_notes').select('body')
    expect(left.data).toEqual([{ body: 'bob 1' }])
  })

  test('a table that is not granted to visitors refuses them', async () => {
    const { data, error } = await anon.from('conf_notes').select('*')
    expect(data).toBeNull()
    expect(error.code).toBe('42501')
  })

  test('a request with no key is refused', async () => {
    const answer = await call('/rest/v1/conf_books?select=id', { key: null })
    expect(answer.status).toBe(401)
  })

  test('a request with a made-up key is refused', async () => {
    const answer = await call('/rest/v1/conf_books?select=id', { key: 'not-a-real-key' })
    expect(answer.status).toBe(401)
  })
})

describe('rest: functions', () => {
  let user
  beforeAll(async () => {
    user = await createUser('rpc')
  })
  afterAll(async () => {
    await deleteUser(user?.id)
  })

  test('rpc calls a function and returns its value', async (context) => {
    await requires(context, 'rest.rpc')
    const { data, error } = await anon.rpc('conf_add', { a: 19, b: 23 })
    expect(error).toBeNull()
    expect(data).toBe(42)
  })

  test('rpc returns rows that can be filtered like a table', async (context) => {
    await requires(context, 'rest.rpc')
    const { data, error } = await anon
      .rpc('conf_books_by_author', { author: 'Stanisław Lem' })
      .select('title')
      .eq('in_print', true)
    expect(error).toBeNull()
    expect(data).toEqual([{ title: 'Solaris' }])
  })

  test('rpc with get: true is a read-only call', async (context) => {
    await requires(context, 'rest.rpc')
    const { data, error } = await anon.rpc('conf_add', { a: 2, b: 3 }, { get: true })
    expect(error).toBeNull()
    expect(data).toBe(5)
  })

  test('a function sees who is calling', async (context) => {
    await requires(context, 'rest.rpc')
    const visitor = await anon.rpc('conf_whoami')
    expect(visitor.data).toEqual({ uid: null, role: 'anon' })
    const signedIn = await user.client.rpc('conf_whoami')
    expect(signedIn.data).toEqual({ uid: user.id, role: 'authenticated' })
    const admin = await service.rpc('conf_whoami')
    expect(admin.data).toEqual({ uid: null, role: 'service_role' })
  })

  test('an error raised in a function reaches the caller', async (context) => {
    await requires(context, 'rest.rpc')
    const { error, status } = await anon.rpc('conf_fail')
    expect(status).toBe(400)
    expect(error.code).toBe('P0001')
    expect(error.message).toBe('conformance failure')
  })

  test('an unknown function answers 404 with a code', async (context) => {
    await requires(context, 'rest.rpc')
    const { error, status } = await anon.rpc('conf_no_such_function')
    expect(status).toBe(404)
    expect(error.code).toBe('PGRST202')
  })
})

describe('rest: the description of the API', () => {
  test('the list of tables and functions needs the service key', async () => {
    const user = await createUser('describe')
    try {
      expect((await call('/rest/v1/')).status).toBe(403)
      expect((await call('/rest/v1/', { token: user.session.access_token })).status).toBe(403)
      const answer = await call('/rest/v1/', { key: serviceKey })
      expect(answer.status).toBe(200)
      expect(typeof answer.json.paths).toBe('object')
    } finally {
      await deleteUser(user.id)
    }
  })
})

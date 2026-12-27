// GraphQL as pg_graphql answers it: the same names, pages and limits, on every database.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

describe('GraphQL', () => {
  let socket
  const ask = async (query, variables, as = socket.anon) => {
    const { status, json, text } = await socket.send('POST', '/graphql/v1', { headers: as, body: { query, variables } })
    assert.equal(status, 200, text)
    return json
  }
  const good = async (...asked) => {
    const { data, errors } = await ask(...asked)
    assert.equal(errors, undefined, JSON.stringify(errors))
    return data
  }
  const wrong = async (...asked) => {
    const { data, errors } = await ask(...asked)
    assert.ok(errors?.length && !data, JSON.stringify(data))
    return errors[0].message
  }
  const ids = async (filter) => (await good('query($f: tFilter) { tCollection(filter: $f, orderBy: [{ id: AscNullsLast }]) { totalCount edges { node { id } } } }', { f: filter })).tCollection
  const rows = async () => (await good('{ tCollection(orderBy: [{ id: AscNullsLast }]) { edges { node { id b } } } }')).tCollection.edges.map(({ node }) => `${node.id}${node.b ?? '~'}`).join(' ')
  const ALL = '1one 2~ 3x'
  const again = () => socket.sql(`truncate public.c, public.t; insert into public.t values (1, 1, 'one', '{1,2}'), (2, null, null, null), (3, 3, 'x', '{}'); insert into public.c values (1, 1, 'c1'), (2, 1, null), (3, 3, 'c3')`)

  before(async () => {
    socket = await start()
    const made = await socket.sql(`
      create table public.t (id integer primary key, a integer, b text, d integer[]);
      create table public.c (id integer primary key, t_id integer references public.t (id) on delete cascade, n text);
      create table public.hidden (id integer primary key, s text);
      create policy p on public.t for all using (b is null or b <> 'secret') with check (b is null or b <> 'forbidden');
      create policy p on public.c for all using (true) with check (true);
      create function public.add_up(a integer, b integer) returns integer language sql immutable as $$ select a + b $$;
      insert into public.hidden values (1, 'never');`)
    assert.equal(made.status, 200, made.text)
  })
  after(() => socket.stop())

  // What each filter matches of the rows 1, 2 and 3
  const filters = [
    [{}, [1, 2, 3]], [{ id: { in: [] } }, []], [{ not: { id: { in: [] } } }, [1, 2, 3]], [{ id: { in: [7] } }, []], [{ id: { eq: null } }, []], [{ not: { id: { eq: null } } }, []], [{ a: { neq: null } }, []], [{ not: { a: { neq: null } } }, []],
    [{ or: [] }, []], [{ or: [{ a: { eq: 1 } }, { id: { in: [] } }] }, [1]], [{ and: [{ a: { eq: 1 } }, { id: { in: [] } }] }, []], [{ or: [{ id: { eq: null } }, { a: { eq: 3 } }] }, [3]], [{ not: { or: [{ a: { eq: 1 } }, { id: { eq: null } }] } }, []],
    [{ id: { gt: 1, lt: 2 } }, []], [{ a: { is: 'NULL' } }, [2]], [{ a: { is: 'NOT_NULL' } }, [1, 3]], [{ not: { a: { eq: 1 } } }, [3]], [{ b: { startsWith: '' } }, [1, 3]], [{ b: { like: '%' } }, [1, 3]], [{ b: { in: [''] } }, []], [{ not: { a: { gt: 0 } } }, []],
    [{ d: { overlaps: [] } }, []], [{ d: { contains: [] } }, [1, 3]], [{ d: { containedBy: [] } }, [3]],
  ]
  for (const [filter, match] of filters) {
    test(`${JSON.stringify(filter)} matches ${match.length} of 3 rows`, async () => {
      await again()
      const found = await ids(filter)
      assert.deepEqual([found.totalCount, found.edges.map(({ node }) => node.id)], [match.length, match])
      const change = 'mutation($f: tFilter, $n: Int!) { updatetCollection(set: { b: "new" }, filter: $f, atMost: $n) { affectedCount records { id } } }'
      const remove = 'mutation($f: tFilter, $n: Int!) { deleteFromtCollection(filter: $f, atMost: $n) { affectedCount records { id } } }'
      if (match.length > 0) {
        for (const query of [change, remove]) assert.match(await wrong(query, { f: filter, n: match.length - 1 }), /too many records/)
      }
      assert.equal(await rows(), ALL)
      const changed = (await good(change, { f: filter, n: 3 })).updatetCollection
      assert.deepEqual([changed.affectedCount, changed.records.map(({ id }) => id).sort()], [match.length, match])
      assert.equal(await rows(), [1, 2, 3].map((id, n) => (match.includes(id) ? `${id}new` : ALL.split(' ')[n])).join(' '))
      await again()
      assert.equal((await good(remove, { f: filter, n: 3 })).deleteFromtCollection.affectedCount, match.length)
      assert.equal(await rows(), ALL.split(' ').filter((_, n) => !match.includes(n + 1)).join(' '))
    })
  }

  test('without a limit a change or delete reaches one row at most', async () => {
    await again()
    for (const query of ['mutation { updatetCollection(set: { b: "new" }) { affectedCount } }', 'mutation { deleteFromtCollection { affectedCount } }', 'mutation($f: tFilter) { deleteFromtCollection(filter: $f) { affectedCount } }', 'mutation($x: Int) { deleteFromtCollection(filter: { id: { eq: $x }, a: { is: NULL } }, atMost: 0) { affectedCount } }']) assert.match(await wrong(query), /too many records/)
    assert.equal(await rows(), ALL)
  })

  test('mutations that go together change everything or nothing', async () => {
    await again()
    assert.ok(await wrong('mutation { insertIntotCollection(objects: [{ id: 9, b: "nine" }]) { affectedCount } deleteFromtCollection(atMost: 1) { affectedCount } }'))
    assert.equal(await rows(), ALL)
  })

  test('policies hold for every field', async () => {
    await again()
    await socket.sql(`insert into public.t values (4, 4, 'secret', null)`)
    assert.equal((await ids({})).totalCount, 3)
    assert.equal((await good('mutation { deleteFromtCollection(filter: { id: { eq: 4 } }) { affectedCount } }')).deleteFromtCollection.affectedCount, 0)
    assert.equal((await good('mutation { updatetCollection(set: { b: "open" }, filter: { id: { eq: 4 } }) { affectedCount } }')).updatetCollection.affectedCount, 0)
    assert.match(await wrong('mutation { insertIntotCollection(objects: [{ id: 5, b: "forbidden" }]) { affectedCount } }'), /row-level security/)
    assert.match(await wrong('mutation { updatetCollection(set: { b: "forbidden" }, filter: { id: { eq: 1 } }) { affectedCount } }'), /row-level security/)
    assert.equal((await good('{ hiddenCollection { totalCount } }')).hiddenCollection.totalCount, 0)
    assert.equal((await good('{ hiddenCollection { totalCount } }', {}, socket.service)).hiddenCollection.totalCount, 1)
    assert.match(await wrong('{ usersCollection { totalCount } }'), /Unknown field/)
    assert.equal(await rows(), ALL)
  })

  test('pages forward and backward, with related rows', async () => {
    await again()
    const page = async (args) => (await good(`{ tCollection(${args}, orderBy: [{ a: AscNullsLast }]) { pageInfo { startCursor endCursor hasNextPage hasPreviousPage } edges { cursor node { id cCollection(orderBy: [{ id: DescNullsLast }]) { totalCount edges { node { n t { id } } } } } } } }`)).tCollection
    const first = await page('first: 2')
    assert.deepEqual(first.edges.map(({ node }) => [node.id, node.cCollection.totalCount, node.cCollection.edges.map((edge) => edge.node.n)]), [[1, 2, [null, 'c1']], [3, 1, ['c3']]])
    assert.deepEqual([first.pageInfo.hasNextPage, first.pageInfo.hasPreviousPage, first.edges[0].node.cCollection.edges[0].node.t.id], [true, false, 1])
    const next = await page(`first: 2, after: "${first.pageInfo.endCursor}"`)
    assert.deepEqual([next.edges.map(({ node }) => node.id), next.pageInfo.hasNextPage, next.pageInfo.hasPreviousPage], [[2], false, true])
    const back = await page(`last: 2, before: "${next.pageInfo.startCursor}"`)
    assert.deepEqual(back.edges.map(({ node }) => node.id), [1, 3])
    assert.deepEqual((await page('first: 0')).edges, [])
  })

  test('values, functions, one row by its id', async () => {
    await again()
    const { add_up: sum, tCollection: found } = await good('{ add_up(a: 2, b: 3) tCollection(filter: { id: { eq: 1 } }) { edges { node { nodeId d } } } }')
    assert.deepEqual([sum, found.edges[0].node.d], [5, [1, 2]])
    const one = await good('query($i: ID!) { node(nodeId: $i) { nodeId ... on t { b } } }', { i: found.edges[0].node.nodeId })
    assert.equal(one.node.b, 'one')
    const text = `'"\\ ; drop table public.t; -- %_`
    assert.equal((await good('mutation($b: String) { updatetCollection(set: { b: $b }, filter: { id: { eq: 1 } }) { records { b } } }', { b: text })).updatetCollection.records[0].b, text)
    assert.deepEqual((await ids({ b: { eq: text } })).edges.map(({ node }) => node.id), [1])
  })

  test('what cannot be asked is refused with a message, never a fault', async () => {
    for (const query of ['{ nope }', '{', '', '{ tCollection { edges } }', '{ tCollection(x: 1) { totalCount } }', '{ tCollection(first: 1, last: 1) { totalCount } }', '{ tCollection(after: "xx") { totalCount } }', '{ ...F } fragment F on Query { ...F }', 'query A { __typename } query B { __typename }', 'mutation($i: Int!) { __typename }', `{ ${'a { '.repeat(3000)}${'} '.repeat(3000)} }`, '{ tCollection(filter: { id: { eq: "x" } }) { totalCount } }']) assert.equal(typeof (await wrong(query)), 'string')
    const { status } = await socket.send('POST', '/graphql/v1', { body: { query: '{ __typename }' } })
    assert.equal(status, 401)
  })

  test('describes itself, only with what the caller may see', async () => {
    const names = async (as) => (await good('{ __schema { types { name } } }', {}, as)).__schema.types.map(({ name }) => name)
    const seen = await names(socket.anon)
    for (const name of ['t', 'tConnection', 'tFilter', 'tInsertInput', 'Query', 'Mutation', 'PageInfo']) assert.ok(seen.includes(name), name)
    await socket.sql('revoke all on public.hidden from anon')
    assert.ok(!(await names(socket.anon)).includes('hidden'))
    assert.ok((await names(socket.service)).includes('hidden'))
  })
})

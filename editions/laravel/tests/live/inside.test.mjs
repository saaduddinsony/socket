// What a function may do for whoever calls it: what they may do themselves, unless it is "security definer"
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, ann
const query = async (text) => {
  const answer = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: text } })
  assert.ok(answer.status < 300, answer.text)
  return answer.json
}
const call = (name, body = {}) => socket.send('POST', `/rest/v1/rpc/${name}`, { headers: ann.headers, body })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  ann = await socket.user('ann@example.com')
  await query(`create table public.purses (id int primary key, owner text, balance int not null default 0, secret text);
    create table public.found (id int primary key);
    alter table public.purses enable row level security; alter table public.found enable row level security;
    create policy "all" on public.purses for all using (true) with check (true); create policy "all" on public.found for all using (true) with check (true);
    revoke all on public.purses, public.found from anon, authenticated;
    grant select (id, owner, balance), insert, update (owner) on public.purses to authenticated;
    insert into public.purses values (1, 'ann', 10, 's1'), (2, 'bob', 20, 's2');
    create view public.purse_list with (security_invoker = true) as select id, owner from public.purses;
    create view public.purse_all with (security_invoker = true) as select id, secret from public.purses;
    grant select on public.purse_list, public.purse_all to authenticated;`)
  const plain = (name, args, returns, body) => `create function public.${name}(${args}) returns ${returns} language sql as $$ ${body} $$;`
  const code = (name, args, returns, body, more = '') => `create function public.${name}(${args}) returns ${returns} language plpgsql ${more} as $$ ${body} $$;`
  await query([
    plain('s_read', '', 'setof int', 'select id from public.purses where balance > 0 order by id'), plain('s_secret', '', 'setof text', 'select secret from public.purses'), plain('s_all', '', 'setof public.purses', 'select * from public.purses'),
    plain('s_table', '', 'table (id int, secret text)', 'select id, secret from public.purses'), plain('s_list', '', 'setof text', 'select owner from public.purse_list order by id'), plain('s_list_all', '', 'setof int', 'select id from public.purse_all'),
    // A name of its own that is also the name of a closed column
    code('p_add', 'nr int, secret text', 'int', 'begin insert into public.purses (id, secret) values (nr, secret); return nr; end'),
    code('p_own', '', 'text', `declare secret text := 'mine'; begin if secret = 'mine' then secret := secret || '!'; end if; return secret; end`),
    code('p_into', '', 'int', 'declare found_id int; balance int; begin select p.id, p.balance into found_id, balance from public.purses as p where p.id = 1; return found_id + balance; end'),
    code('p_loop', '', 'text', `declare r record; words text := ''; begin for r in select p.id, case when p.balance > 15 then 'rich' else 'poor' end as how from public.purses as p order by p.id loop words := words || r.how; end loop; return words; end`),
    code('p_loop_secret', '', 'text', `declare r record; words text := ''; begin for r in select p.id, p.secret from public.purses as p loop words := words || r.secret; end loop; return words; end`),
    code('p_if', '', 'int', `begin if exists (select 1 from public.purses as p where p.secret = 's1') then return 1; end if; return 0; end`),
    code('p_raise', '', 'int', 'begin update public.purses set balance = 1000 where id = 1; return 1; end'), code('p_rename', '', 'int', `begin update public.purses set owner = 'Ann' where id = 1; return 1; end`),
    code('p_raise_late', 'go boolean', 'int', 'begin if not go then return 0; end if; perform public.p_raise(); return 1; end'),
    code('p_drop', '', 'int', 'begin delete from public.purses; return 1; end'), code('d_secret', '', 'text', 'begin return (select p.secret from public.purses as p where p.id = 1); end', `security definer set search_path = ''`),
    code('p_upsert', '', 'int', `begin insert into public.purses (id, balance) values (1, 99) on conflict (id) do update set balance = excluded.balance; return 1; end`),
    `grant execute on all functions in schema public to authenticated;`,
  ].join('\n'))
})
after(() => socket.stop())

test('what they may do themselves works, also with names that a closed column has', async () => {
  for (const [name, body, wanted] of [['s_read', {}, [1, 2]], ['s_list', {}, ['ann', 'bob']], ['p_own', {}, 'mine!'], ['p_into', {}, 11], ['p_loop', {}, 'poorrich'], ['p_add', { nr: 3, secret: 'new' }, 3], ['p_rename', {}, 1], ['d_secret', {}, 's1']]) {
    const answer = await call(name, body)
    assert.deepEqual([name, answer.status, answer.json], [name, 200, wanted], answer.text)
  }
  assert.deepEqual(await query('select owner, secret from public.purses where id in (1, 3) order by id'), [{ owner: 'Ann', secret: 's1' }, { owner: null, secret: 'new' }])
})
test('and what they may not is refused inside a function, a function in it and a view', async () => {
  const before = await query('select * from public.purses order by id')
  for (const name of ['s_secret', 's_all', 's_table', 's_list_all', 'p_loop_secret', 'p_if', 'p_raise', 'p_drop', 'p_upsert']) {
    const answer = await call(name)
    assert.deepEqual([name, answer.status, answer.json.code], [name, 403, '42501'], answer.text)
  }
  assert.equal((await call('p_raise_late', { go: true })).status, 403)
  assert.deepEqual(await query('select * from public.purses order by id'), before)
})
test('a row that is there is not changed in columns that they may only fill', async () => {
  const upsert = (body) => socket.send('POST', '/rest/v1/purses', { headers: { ...ann.headers, Prefer: 'resolution=merge-duplicates' }, body })
  assert.equal((await upsert({ id: 1, balance: 1_000_000 })).status, 403)
  assert.equal((await upsert({ id: 9, balance: 5 })).status, 403)
  assert.deepEqual(await query('select balance from public.purses where id = 1'), [{ balance: 10 }])
})

// What the Project Copilot is told of a definition: how it works, and never a secret that somebody wrote into it
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const known = ['api_key', 'state', 'code', 'doors', 'public', 'odd "one', 'total sum']
const read = (texts, kept = ['api_key', 'hint'], own = false) => {
  const { stdout, stderr } = spawnSync('php', [fileURLToPath(new URL('definitions.php', import.meta.url))], { input: JSON.stringify(texts.map((text) => [text, kept, known, own])), encoding: 'utf8', maxBuffer: 2 ** 26 })
  return JSON.parse(stdout || JSON.stringify(stderr))
}
/** Every way to write a text, in Postgres and in MySQL. Each says "hush", and some of them only once they are worked out. */
const forms = [
  "'hush'", "'it''s hush'", "' hush '", "e'hush'", "E'hu\\'sh'", "E'hu''sh'", "E'\\\\'  'hush'", "E'\\x68ush'", "E'\\150ush'", "E'\\u0068ush'", "U&'hush'", "u&'hu\\0073h'", "U&'hu!0073h' uescape '!'",
  "x'68757368'", "X'68757368'", "b'01101000'", "B'0110' '1000'", "N'hush'", "n'hush'", "'hu'\n'sh'", "'hu' -- and\n  'sh'", "'hu' /* and */ 'sh'", "E'hu'\n'\\'sh'", "'hu' || 'sh'", "concat('hu', 'sh')",
  '$$hush$$', '$q$hush$q$', "$a$hu$b$sh$a$", "$a$'$a$ || $a$hush$a$", "$é$hush$é$", "$$it's hush$$", "text 'hush'", "cast('hush' as text)", "'hush'::varchar(9)", "array['hush', 'x']", '(((\'hush\')))',
  '"hush"', '"it\'s hush"', '"hu""sh"', '"hu\\"sh"', "'hu\\'sh'", "'a\\' , 'hush'", "'a\\\\' , 'hush'", '0x68757368', '0X68757368', "_utf8'hush'", "_utf8mb4 'hush'", "_latin1 x'68757368'", "_binary'hush'",
  "'hush", '$$hush', '$q$hush$Q$', '"hush', "E'hush\\'", "'a' /* hush' */", "'a' /* /* hush */", "'a' -- hush'\n", "'a' # hush'\n", "'{\"k\": \"hush\"}'", "'a=hush;b=c'",
]
const secret = /hu(?:""|''|\\'|\\"|.{1,14}?)?sh|sh'|68757368|01101000|'0110|150|0068|0073/

test('a text about a kept column goes out, however it is written and wherever it stands', () => {
  const places = {
    policy: (f) => `api_key = ${f}`, turned: (f) => `${f} = api_key`, quoted: (f) => `("API_KEY" <> ${f}) and state = 'open'`, list: (f) => `api_key in ('a', ${f})`, apart: (f) => `length(api_key) > 7 or state = ${f}`,
    between: (f) => `case when api_key is null then ${f} else state end`, view: (f) => `select id, state as "total sum" from doors where state = 'open' and api_key = ${f}`, setting: (f) => `current_setting('app.api-key') = ${f}`, header: (f) => `state ->> 'x-api-key' = ${f}`,
    coded: (f) => `crypt(${f}, code) = code`, spelled: (f) => `U&"\\0061pi_key" = ${f}`, body: (f) => `begin if state = 'a' then return 1; end if; new.api_key := ${f}; end`, variable: (f) => `declare v_secret text := ${f}; begin return 1; end`,
    late: (f) => `declare v text := ${f}; begin v := v || 'a'; return api_key = v; end`, whole: (f) => `create function public.f() returns int language sql as $body$ select api_key = ${f} $body$`, argument: (f) => `create function public.f(api_key text) returns boolean language sql as $body$ select $1 = ${f} $body$`,
    run: (f) => `begin execute $run$ update doors set api_key = ${f} $run$; end`, format: (f) => `begin execute format($run$ alter role %I password ${f} $run$, state); end`,
  }
  const asked = Object.entries(places).flatMap(([place, write]) => forms.map((form) => [place, form, write(form)]))
  const told = read(asked.map(([, , text]) => text))
  for (const [at, [place, form, text]] of asked.entries()) {
    assert.doesNotMatch(told[at], secret, `${place} ${form}\n${text}\n${told[at]}`)
    assert.match(told[at], /\[hidden\]/, `${place} ${form}`)
  }
  // The default of such a column does not name it
  for (const [at, text] of read(forms, [], true).entries()) assert.doesNotMatch(text, secret, `${forms[at]}\n${text}`)
})

test('what says how a rule works stays', () => {
  const same = [
    "state = 'open' and code <> 'front'", "(auth.jwt() ->> 'role') = 'admin'", "bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text", "state ~ '^\\w+@example\\.com$'", "state #>> '{a,b}' = 'x'",
    'begin if new.state = $$open$$ then return new; end if; execute $q$select 1$q$; return old; end', "create function public.f() returns text language sql as $function$ select 'hello' $function$", "create function public.f() returns text language sql as 'select ''hello'''",
    'select id, 5 as "total sum" from doors -- a note\n where state = \'a\' /* another */ limit 100', "\"odd \"\"one\" = 'x'", "code between 1 and 1000 and state = E'a\\nb'", "state is null", "$1 = 'a'",
  ]
  assert.deepEqual(read(same), same)
  assert.equal(read(["state = 'open' and api_key = 'hush'"])[0], "state = '[hidden]' and api_key = '[hidden]'")
  assert.equal(read(['begin /* why */ v_secret := $q$hush$q$; return state; end'])[0], "begin /* [hidden] */ v_secret := '[hidden]'; return state; end")
  assert.equal(read(['create function public.f() returns int as $b$ begin new.api_key := \'hush\'; end $b$ language plpgsql'])[0], "create function public.f() returns int as $b$ begin new.api_key := '[hidden]'; end $b$ language plpgsql")
})

test('what looks like a key goes out anywhere, in one piece or in several', () => {
  const told = read(["state = 'k9f3a7d1c5e8b2040aa1'", "state = 'k9f3a7d1' || 'c5e8b2040aa1'", "state = 'k9f3a7d1'\n'c5e8b2040aa1'", 'state = $$k9f3a7d1c5e8b2040aa1$$', 'state = "k9f3a7d1c5e8b2040aa1"', "state = 'a' -- k9f3a7d1c5e8b2040aa1", "code = 481516234211", "state = '{\"authorization\": \"k9f3\"}'", "state = 'password k9f3'", "begin execute 'set api_key = ''k9f3'''; end"])
  for (const text of told) assert.doesNotMatch(text, /k9f3|c5e8|4815/, text)
})

test('a long one is read in time', () => {
  const start = Date.now()
  const [told, longer] = read([`begin x := '${"a''b".repeat(20_000)}'; ${"y := 'z'; ".repeat(10_000)} api_key := 'hush'; end`, `begin x := '${"a''b".repeat(100_000)}'; api_key := 'hush'; end`])
  assert.doesNotMatch(told, secret)
  assert.match(told, /^begin x := '\[hidden\]'; y := /)
  assert.equal(longer, '[hidden]')
  let deep = "state = 'a'"
  for (let n = 0; n < 40; n++) deep = `$a${n}$ ${deep} $a${n}$`
  assert.match(read([`state = ${deep}`])[0], /^state = \$a39\$.*\[hidden\].*\$a39\$$/s)
  assert.ok(Date.now() - start < 20_000)
})

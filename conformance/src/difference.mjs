// What differs between two bundles: a folder and what an install exports. Pure: text in,
// facts out. Nothing here talks to an install, and nothing here writes.

import { check, condition, flat, index, objects, tokens, type } from './sql.mjs'

const json = (files, path, fallback) => {
  if (files[path] === undefined) return fallback
  try {
    return JSON.parse(files[path])
  } catch {
    throw new Error(`${path} is not valid JSON`)
  }
}

/** The `key = value` lines of socket.toml, by section */
function manifest(text = '') {
  const found = { '': {} }
  let section = ''
  for (const line of text.split('\n').map((one) => one.trim())) {
    const head = /^\[([\w.-]+)\]$/.exec(line)
    const pair = /^([\w-]+)\s*=\s*(.+)$/.exec(line)
    if (head) found[(section = head[1])] ??= {}
    else if (pair && !line.startsWith('#')) {
      try {
        found[section][pair[1]] = JSON.parse(pair[2])
      } catch {
        // An import says what is wrong with such a line
      }
    }
  }
  return found
}

const OBJECTS = new Set(['id', 'bucket_id', 'name', 'owner', 'owner_id', 'metadata', 'user_metadata', 'path_tokens', 'version', 'created_at', 'updated_at', 'last_accessed_at'])
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * A bundle as a list of things, each with the facts that make it what it is.
 * `exact` holds the same facts as they are written, for what people read.
 */
export function describe(files) {
  const about = manifest(files['socket.toml'])
  const things = new Map()
  const add = (kind, name, facts, exact = {}) => things.set(`${kind} ${name}`, { kind, name, facts, exact })

  const schema = { schemas: [], enums: [], tables: [], ...json(files, 'schema/tables.json', {}) }
  // A schema from another kind of database names types that only that database has
  const postgres = (about.source?.engine ?? 'postgres') === 'postgres'
  for (const name of schema.schemas) add('schema', name, {})
  for (const one of schema.enums ?? []) add('type', `${one.schema}.${one.name}`, { values: one.values.join(', ') })
  // With the columns of every table, "org" and "docs.org" in a rule can be told to be one
  const known = new Map([['storage.objects', OBJECTS], ...schema.tables.map((table) => [`${table.schema}.${table.name}`, new Set(table.columns.map((column) => column.name))])])
  for (const table of schema.tables) {
    const name = `${table.schema}.${table.name}`
    add('table', name, { 'row security': table.row_security ? 'on' : 'off', 'primary key': (table.primary_key ?? []).join(', ') || 'none' })
    for (const column of table.columns) {
      const counts = /^nextval\(/i.test(column.default ?? '')
      const exactType = postgres && column.native_type ? type(column.native_type) : null
      add('column', `${name}.${column.name}`, {
        type: column.type === 'enum' || column.type === 'other' ? (exactType ?? type(column.native_type)) : column.type,
        'exact type': exactType,
        'may be empty': column.nullable ? 'yes' : 'no',
        ...(postgres ? { default: column.generated || counts || column.default === null ? null : condition(column.default) } : {}),
        'counts up': column.identity ?? (counts ? 'by default' : null),
        'computed from': column.generated ? condition(column.default) : null,
      }, { default: column.default, 'computed from': column.default })
    }
    for (const key of table.foreign_keys ?? []) {
      const to = key.references
      add('foreign key', `${name}.${key.name}`, {
        points: `${key.columns.join(', ')} to ${to.schema}.${to.table} (${to.columns.join(', ')})`,
        'on delete': key.on_delete ?? 'no action',
        'on update': key.on_update ?? 'no action',
      })
    }
    for (const one of table.unique ?? []) add('unique key', `${name}.${one.name}`, { columns: one.columns.join(', ') })
    if (postgres) {
      for (const one of table.checks ?? []) add('check', `${name}.${one.name}`, { condition: check(one.expression, { table: name, known }) }, { condition: one.expression })
      for (const one of table.indexes ?? []) add('index', `${name}.${one.name}`, { definition: index(one.definition) }, { definition: one.definition })
    }
  }

  for (const policy of json(files, 'policies/policies.json', [])) {
    const rule = policy.rule
    const written = (policy.using ?? null) !== null || (policy.check ?? null) !== null
    const action = (written ? policy.action : (rule?.action ?? policy.action)).toLowerCase()
    const roles = (written ? (policy.roles ?? []) : (rule?.who ?? [])).filter((role) => role !== 'public')
    const said = (rows) => (rows === undefined || rows === null ? null : rows === 'all' ? 'true' : rows === 'none' ? 'false' : `"${rows.own.replaceAll('"', '""')}" = auth.uid()`)
    const using = written ? (policy.using ?? null) : action === 'insert' ? null : said(rule?.rows)
    const own = written ? (policy.check ?? null) : action === 'insert' ? said(rule?.rows) : ['update', 'all'].includes(action) ? said(rule?.accepts ?? rule?.rows) : null
    // Without a condition of its own for new rows, Postgres takes the one for the rows that are there
    const accepts = own ?? (['update', 'all'].includes(action) ? using : null)
    const about = { table: `${policy.schema}.${policy.table}`, known }
    add('policy', `${policy.schema}.${policy.table}.${policy.name}`, {
      for: action,
      who: [...roles].sort(order).join(', ') || 'everybody',
      kind: policy.permissive === false ? 'restrictive' : 'permissive',
      'rows it covers': condition(using, about),
      'new rows it accepts': condition(accepts, about),
    }, { 'rows it covers': using, 'new rows it accepts': accepts })
  }

  const sql = files['schema/postgres.sql']
  const hasSql = postgres && sql !== undefined
  if (hasSql) {
    const found = objects(sql, known)
    for (const [name, facts] of found.functions) add('database function', name, facts)
    for (const [name, { kind, text, ...facts }] of found.views) add(kind, name, facts, { query: text })
    for (const [name, facts] of found.triggers) add('trigger', name, facts)
    for (const [name, facts] of found.rights) add('rights', name, facts)
  }
  // What Postgres has beyond a schema, where the two can differ without one of them being wrong
  for (const bucket of json(files, 'storage/buckets.json', [])) {
    add('bucket', bucket.id, {
      public: bucket.public ? 'yes' : 'no',
      'largest file': bucket.file_size_limit ?? null,
      'kinds of files': bucket.allowed_mime_types ? [...bucket.allowed_mime_types].sort(order).join(', ') : null,
    })
  }
  for (const one of json(files, 'realtime/tables.json', [])) add('live changes', `${one.schema}.${one.table}`, {})

  const list = json(files, 'functions/functions.json', [])
  for (const one of Array.isArray(list) ? list : []) {
    const start = `functions/${one.slug}/`
    const own = new Map(Object.entries(files).filter(([path]) => path.startsWith(start)).map(([path, text]) => [path.slice(start.length), text]))
    for (const [path, text] of Object.entries(one.files ?? {})) own.set(path, text)
    add('function', one.slug, {
      'called': one.name || one.slug,
      'start file': one.entrypoint || 'index.ts',
      'needs a token': one.verify_jwt === false ? 'no' : 'yes',
      files: Object.fromEntries([...own].sort(([a], [b]) => order(a, b))),
    })
  }

  // The older file says how people can sign in, the newer one holds the settings themselves
  const own = files['auth/config.json'] !== undefined
  const settings = json(files, own ? 'auth/config.json' : 'auth/settings.json', {})
  const spread = (value, name = '') => {
    for (const [key, one] of Object.entries(value)) {
      if (one && typeof one === 'object' && !Array.isArray(one)) spread(one, `${name}${key}.`)
      else add('sign-in setting', `${name}${key}`, { value: Array.isArray(one) ? one.join(', ') : one })
    }
  }
  spread(settings)

  const seeds = Object.keys(files).map((path) => /^seed\/(.+)\.ndjson$/.exec(path)?.[1]).filter(Boolean)
  return { about, things, hasSql, postgres, ownSettings: own, schemas: schema.schemas, seeds, secrets: json(files, 'functions/secrets.json', []) }
}

const KINDS = ['schema', 'type', 'table', 'column', 'foreign key', 'unique key', 'check', 'index', 'policy', 'rights', 'view', 'materialized view', 'database function', 'trigger', 'live changes', 'bucket', 'function', 'sign-in setting']
/** Inside something that is added or removed whole, these say nothing new */
const INSIDE = { column: 1, 'foreign key': 1, 'unique key': 1, check: 1, index: 1, policy: 1, trigger: 1, 'live changes': 0 }
const WIDER = {
  integer: ['bigint', 'decimal', 'text'], bigint: ['decimal', 'text'], decimal: ['text'], float: ['text'], boolean: ['text'], uuid: ['text'], date: ['datetime', 'text'], time: ['text'], datetime: ['text'], json: ['text'],
}
/** SQL that another database wrote can look different and say the same */
const WRITTEN = new Set(['default', 'computed from', 'condition', 'definition', 'rows it covers', 'new rows it accepts', 'query', 'when', 'settings', 'runs', 'options', 'inputs', 'returns'])

const engine = (about) => `${about.source?.edition ?? ''} ${about.source?.database ?? about.source?.engine ?? 'postgres'}`

/** Whether everything of one exact type fits into another */
function fits(from, to) {
  if (from === to) return true
  const length = (text) => /\((\d+)(?:,(\d+))?\)/.exec(text)?.slice(1).map((one) => Number(one ?? 0))
  const [a, b] = [length(from), length(to)]
  const plain = (text) => text.replace(/\(.*?\)/, '')
  const texts = ['text', 'character varying', 'character', 'citext']
  if (texts.includes(plain(from)) && texts.includes(plain(to))) return !b || (a !== undefined && b[0] >= a[0])
  if (plain(from) === 'numeric' && plain(to) === 'numeric') return !b || (a !== undefined && b[1] >= a[1] && b[0] - b[1] >= a[0] - a[1])
  const whole = ['smallint', 'integer', 'bigint']
  if (whole.includes(from) && whole.includes(to)) return whole.indexOf(to) >= whole.indexOf(from)
  if (['json', 'jsonb'].includes(from) && ['json', 'jsonb'].includes(to)) return true
  if (from === 'real' && to === 'double precision') return true
  return undefined
}

/**
 * @param {Record<string, string>} folder the files of the folder
 * @param {Record<string, string>} install the files that the install exports
 */
export function difference(folder, install) {
  const [there, here] = [describe(folder), describe(install)]
  const sameWriter = engine(there.about) === engine(here.about)
  const added = []
  const changed = []
  const removed = []
  const drops = []
  const parentOf = ({ kind, name }) => (INSIDE[kind] === undefined ? null : kind === 'live changes' ? name : name.split('.').slice(0, 2).join('.'))
  const wholly = (one, other) => {
    const table = parentOf(one)
    if (table !== null) return other.things.has(`table ${table}`) || other.things.has(`view ${table}`) || table === 'storage.objects'
    // Rights on something that is new come with it
    if (one.kind === 'rights') return other.things.has(one.name.startsWith('function ') ? `database ${one.name}` : one.name) || other.things.has(one.name.replace(/^table /, 'view '))
    return true
  }
  const comparable = (one, other) => {
    if (['database function', 'trigger', 'rights', 'view', 'materialized view'].includes(one.kind)) return other.hasSql
    if (['check', 'index'].includes(one.kind)) return other.postgres
    // Each edition exports the settings it has. One that the other does not know is no difference.
    // A text that is missing is the usual one.
    return one.kind !== 'sign-in setting' || (there.ownSettings && here.ownSettings && /^(MAILER|SMS|MFA_PHONE)_/.test(one.name))
  }

  for (const [key, one] of there.things) {
    const old = here.things.get(key)
    if (!old) {
      if (comparable(one, here) && wholly(one, here)) added.push({ kind: one.kind, name: one.name, ...brief(one) })
      continue
    }
    const what = []
    for (const fact of new Set([...Object.keys(one.facts), ...Object.keys(old.facts)])) {
      if (!(fact in one.facts) || !(fact in old.facts)) continue
      const [now, then] = [one.facts[fact], old.facts[fact]]
      if (fact === 'files') {
        for (const path of [...new Set([...Object.keys(now), ...Object.keys(then)])].sort(order)) {
          if (now[path] === then[path]) continue
          what.push({ what: `file ${path}`, install: path in then ? lines(then[path]) : null, folder: path in now ? lines(now[path]) : null })
        }
      } else if (fact === 'exact type') {
        // The plain type says it already, or one of the two has no exact one
        if (now !== null && then !== null && now !== then && one.facts.type === old.facts.type) what.push({ what: 'type', install: then, folder: now })
      } else if (now !== then) {
        const unsure = !sameWriter && WRITTEN.has(fact)
        // The edition for shared hosting keeps every table closed, whatever a script says
        const because = fact === 'row security' && now === 'off' && here.about.source?.edition === 'php' ? { because: 'this edition keeps every table closed until a policy opens it' } : {}
        what.push({ what: fact, install: shown(old, fact), folder: shown(one, fact), ...because, ...(unsure ? { may_be_the_same: true } : {}) })
      }
    }
    if (what.length === 0) continue
    changed.push({ kind: one.kind, name: one.name, what, ...(what.every((item) => item.may_be_the_same) ? { may_be_the_same: true } : {}) })
    if (one.kind === 'column') {
      const wide = one.facts.type === old.facts.type ? fits(old.facts['exact type'] ?? '', one.facts['exact type'] ?? '') ?? false : (WIDER[old.facts.type] ?? []).includes(one.facts.type)
      const kinds = what.some((item) => item.what === 'type')
      if (kinds && !wide) drops.push({ kind: 'column', name: one.name, table: parentOf(one), because: `what does not fit ${one.facts['exact type'] ?? one.facts.type}` })
    }
    if (one.kind === 'type') {
      const gone = old.facts.values.split(', ').filter((value) => !one.facts.values.split(', ').includes(value))
      if (gone.length > 0) drops.push({ kind: 'type', name: one.name, because: `rows that hold ${gone.join(', ')}` })
    }
  }
  for (const [key, one] of here.things) {
    if (there.things.has(key) || !comparable(one, there) || !wholly(one, there)) continue
    removed.push({ kind: one.kind, name: one.name, ...brief(one) })
    if (one.kind === 'table') drops.push({ kind: 'table', name: one.name, table: one.name, because: 'the folder does not have it' })
    if (one.kind === 'materialized view') continue
    if (one.kind === 'column') drops.push({ kind: 'column', name: one.name, table: parentOf(one), because: 'the folder does not have it' })
  }

  const sort = (list) => list.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || order(a.name, b.name))
  const tablesOf = (side) => [...side.things.values()].filter((one) => one.kind === 'table').map((one) => one.name)
  const side = ({ about }) => ({ project: about.project?.name ?? null, edition: about.source?.edition ?? null, version: about.source?.version ?? null, exported_at: about.source?.exported_at ?? null })
  return {
    same: added.length + changed.length + removed.length === 0,
    folder: side(there),
    install: side(here),
    added: sort(added),
    changed: sort(changed),
    removed: sort(removed),
    would_drop: sort(drops),
    push: {
      // "push" makes everything or nothing, so one table that is there stops it
      stopped_by: [...there.things.values()]
        .filter((one) => ['type', 'table', 'view', 'materialized view', 'database function'].includes(one.kind) && here.things.has(`${one.kind} ${one.name}`))
        .concat(changed.filter((one) => one.kind === 'function'))
        .map(({ kind, name }) => ({ kind, name })),
      // "push --replace" drops these schemas first, with everything in them
      replaces_schemas: there.schemas.filter((name) => here.schemas.includes(name)),
      replaces_tables: tablesOf(here).filter((name) => there.schemas.includes(name.split('.')[0])),
      brings_rows_of: there.seeds,
    },
    missing_secrets: (Array.isArray(there.secrets) ? there.secrets : []).filter((name) => !here.secrets.includes(name)),
    left_out: [...new Set([...(there.about.contents?.server_functions_left_out ?? []), ...(here.about.contents?.server_functions_left_out ?? [])])],
  }
}

const lines = (text) => `${text.split('\n').length} ${text.includes('\n') ? 'lines' : 'line'}`
const shown = (one, fact) => {
  const text = one.exact[fact] ?? one.facts[fact]
  return fact === 'body' && text?.includes('\n') ? lines(text) : one.kind === 'sign-in setting' && typeof text === 'boolean' ? (text ? 'on' : 'off') : text
}

/** What to say about something that is there on one side only */
function brief({ kind, facts }) {
  if (kind === 'column') return { is: [facts['exact type'] ?? facts.type, facts['may be empty'] === 'no' ? 'not empty' : ''].filter(Boolean).join(', ') }
  if (kind === 'type') return { is: facts.values }
  if (kind === 'function') return { is: `${Object.keys(facts.files).length} ${Object.keys(facts.files).length === 1 ? 'file' : 'files'}` }
  if (kind === 'policy') return { is: `${facts.for}, for ${facts.who}` }
  if (kind === 'rights') return { is: `visitors: ${facts.anon}. Signed-in users: ${facts.authenticated}` }
  if (kind === 'sign-in setting') return { is: 'a text of its own' }
  if (kind === 'bucket') return { is: facts.public === 'yes' ? 'public' : 'private' }
  return {}
}

// ---------------------------------------------------------------------------
// For people
// ---------------------------------------------------------------------------

const MOST = 200
const value = (one) => {
  if (one === null || one === undefined || one === '') return 'nothing'
  const text = flat(tokens(String(one))).length > 0 ? String(one).replace(/\s+/g, ' ').trim() : String(one)
  return text.length > MOST ? `${text.slice(0, MOST)}...` : text
}

/** The same facts as plain text */
export function report(found, { folder = 'the folder', install = 'the install' } = {}) {
  const out = [`${folder} compared with ${install}`]
  const names = (list, most = 8) => (list.length > most ? `${list.slice(0, most).join(', ')} and ${list.length - most} more` : list.join(', '))
  const part = (title, list, sign) => {
    if (list.length === 0) return
    out.push('', `${title} (${list.length})`)
    for (const one of list) {
      out.push(`  ${sign} ${one.kind} ${one.name}${one.is ? `: ${one.is}` : ''}`)
      for (const item of one.what ?? []) {
        out.push(`      ${item.what}: ${value(item.install)} -> ${value(item.folder)}${item.because ? `  (${item.because})` : ''}${item.may_be_the_same ? '  (written by another edition, and may be the same)' : ''}`)
      }
    }
  }
  part('Added: in the folder, and not in the install', found.added, '+')
  part('Changed: the install, then the folder', found.changed, '~')
  part('Removed: in the install, and not in the folder', found.removed, '-')
  if (found.same) out.push('', 'Nothing differs.')

  const lost = found.would_drop.filter((one) => one.has_rows !== false)
  if (found.would_drop.length > 0) {
    out.push('', lost.length > 0 ? 'Data that is lost if the install becomes like the folder' : 'No data is lost if the install becomes like the folder: what would go holds no rows.')
    for (const one of lost) out.push(`  ! ${one.kind} ${one.name}: ${one.because}${one.has_rows === true ? ', and it has rows' : one.has_rows === null ? ', and the install could not say whether it has rows' : ''}`)
  }

  if (!found.same) {
    const { stopped_by: stop, replaces_schemas: schemas, loses_rows_of: rows } = found.push
    out.push('', 'What a push does')
    if (stop.length > 0) out.push(`  push stops and changes nothing, because this is there already: ${names(stop.map((one) => one.name))}`)
    else out.push('  push adds what the folder has.')
    if (schemas.length > 0) {
      out.push(`  push --replace drops ${schemas.length === 1 ? 'the schema' : 'the schemas'} ${schemas.join(', ')} with everything in ${schemas.length === 1 ? 'it' : 'them'}, and makes ${schemas.length === 1 ? 'it' : 'them'} again from the folder.`)
      if (rows === undefined) out.push(`  Rows of these tables are lost: ${names(found.push.replaces_tables)}`)
      else if (rows.length > 0) out.push(`  ! These tables have rows now, or the install could not say, and only what lies in the folder's seed comes back: ${names(rows, 40)}`)
      else out.push('  No table in there has rows, so none are lost.')
    }
  }
  if (found.missing_secrets.length > 0) out.push('', `Secrets that functions in the folder can read and the install does not have: ${found.missing_secrets.join(', ')}`)
  if (found.left_out.length > 0) out.push('', `Functions in PHP that were left out, because PHP functions are switched off where they are: ${found.left_out.join(', ')}`)
  out.push('', 'Rows, users and uploaded files are not compared.')
  return out.join('\n')
}

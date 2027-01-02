/*
 * What the dashboard needs in the browser when PHP and possibly MySQL stand behind it.
 *
 * 1. Requests to /api go to where this Socket is installed, which may be a folder.
 * 2. The pages ask a database what it holds with queries on Postgres' own catalog. MySQL has no such
 *    catalog, so a small Postgres in this browser tab answers them. It holds the shape of the tables
 *    and nothing that is in them. Every other query goes to the server.
 * 3. A form that the browser sends by itself goes in the body, never into the address.
 */
;(() => {
  document.addEventListener('submit', ({ target }) => target.hasAttribute('method') || target.setAttribute('method', 'post'), true)
  const base = new URL(document.currentScript.src).pathname.replace(/\/socket-dashboard\.js$/, '')
  const send = window.fetch.bind(window)
  const projects = new Map()

  /** The query without comments, and without what stands in quotes */
  const bare = (sql) =>
    sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''")
      .replace(/'(?:[^']|'')*'/g, "''")

  const catalog =
    /\b(pg_catalog|information_schema|pg_(class|namespace|attribute|attrdef|constraint|index|indexes|proc|type|enum|policy|policies|trigger|roles|authid|auth_members|extension|available_extensions|available_extension_versions|publication|publication_tables|publication_rel|description|depend|views|matviews|tables|sequences|sequence|settings|stat_\w+|statio_\w+|database|user|language|foreign_\w+|user_mapping\w*|rewrite|rules|event_trigger|cast|operator|opclass|am|get_\w+|total_relation_size|relation_size|table_size|indexes_size|database_size|size_pretty|table_is_visible|collation|range|inherits|partitioned_table|locks|timezone_names|cron_\w*))\b|::\s*reg(class|proc|procedure|type|role|namespace)|\bto_reg\w+\s*\(|\bcurrent_setting\s*\(|\bversion\s*\(\s*\)|\bshow\s+\w+/i
  const writes = /\b(insert\s+into|update\s+("?\w+"?\.)?"?\w+"?\s+set|delete\s+from|merge\s+into|create|alter|drop|grant|revoke|truncate|comment\s+on|refresh|vacuum|analyze|do|call|copy|notify|set\s+(local\s+)?role|reindex)\b/i

  /** Whether the catalog alone answers it: it changes nothing and reads no table of the project */
  const isCatalogQuery = (sql) => {
    const text = bare(sql)
    if (!catalog.test(text)) return false
    const rest = text.replace(/\b(create(\s+or\s+replace)?|drop)\s+(function|type|table)(\s+if\s+exists)?\s+pg_temp\s*\.[^;]*(;|$)/gi, ' ').replace(/\bset\s+(local\s+)?(search_path|statement_timeout)\b[^;]*;/gi, ' ')
    if (writes.test(rest)) return false
    const own = new Set([...rest.matchAll(/(?:\bwith\b(?:\s+recursive)?|,|\))\s*"?(\w+)"?\s*(?:\([^()]*\))?\s+as\s+(?:not\s+)?(?:materialized\s+)?\(/gi)].map((m) => m[1].toLowerCase()))
    for (const [, schema, name, call] of rest.matchAll(/\b(?:from|join)\s+(?:only\s+|lateral\s+)?(?:"?(\w+)"?\s*\.\s*)?"?(\w+)"?(\s*\()?/gi)) {
      if (call || /^(select|lateral|unnest|generate_series)$/i.test(name)) continue
      // The buckets are in this tab too, since pages ask for them together with the rules on files
      if (/^storage$/i.test(schema ?? '') && /^buckets$/i.test(name) && /\bpg_\w+/i.test(rest)) continue
      if (schema ? /^(pg_catalog|information_schema)$/i.test(schema) : /^pg_/i.test(name) || own.has(name.toLowerCase())) continue
      // "extract(epoch from now())" and the like name no table
      if (!schema && !new RegExp(`\\b(from|join)\\s+(only\\s+)?"?${name}"?\\s*(as\\s|\\w|,|;|$|\\))`, 'i').test(rest)) continue
      return false
    }
    return true
  }

  /**
   * "select (query) as a, (query) as b": each part on its own, or null for any other query.
   * Some pages count users and tables in one go, and the two live in different places here.
   */
  const parts = (sql) => {
    const text = sql.trim().replace(/;$/, '')
    if (!/^select\s+\(/i.test(text)) return null
    const found = []
    let depth = 0
    let quote = false
    let start = 6
    for (let i = 6; i <= text.length; i++) {
      const c = text[i]
      if (c === "'") quote = !quote
      if (quote) continue
      if (c === '(') depth++
      if (c === ')') depth--
      if (depth === 0 && (c === ',' || c === undefined)) {
        const item = text.slice(start, i).trim()
        if (!/^\([\s\S]*\)\s*(::\s*\w+)?\s+as\s+"?\w+"?$/i.test(item)) return null
        found.push(`select ${item}`)
        start = i + 1
      }
    }
    return found.length > 1 ? found : null
  }

  /** The same text with everything in quotes blanked out, at the same length */
  const masked = (sql) =>
    sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|\$(\w*)\$[\s\S]*?\$\1\$|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (part) => 'q'.repeat(part.length))

  /**
   * Some changes come as a block that looks something up in the catalog and then changes it. The
   * block runs in this tab, where the catalog is, and what it wants to change is written down and
   * sent to the server. Null for anything else.
   */
  const rewritten = (sql) => {
    let found = false
    const mask = masked(sql)
    const parts = []
    let from = 0
    while (from < sql.length) {
      let end = mask.indexOf(';', from)
      if (end === -1) end = sql.length
      parts.push(sql.slice(from, end))
      from = end + 1
    }
    const result = parts.map((part) => {
      if (!bare(part).trim()) return ''
      const block = part.match(/^\s*do\s+(?:language\s+\w+\s+)?\$(\w*)\$([\s\S]*)\$\1\$(?:\s*language\s+\w+)?\s*$/i)
      if (block && catalog.test(bare(block[2]))) {
        found = true
        return recorded(block[2])
      }
      const keep = `insert into pg_catalog.socket_said (sql) values ($socket_said$${part}$socket_said$);`
      return /^\s*(begin|commit|start\s+transaction|end)\s*$/i.test(bare(part)) ? keep : `${keep}${part};`
    })
    return found ? result.join('\n') : null
  }

  /** The block, with each change in it also written down */
  const recorded = (body) => {
    const mask = masked(body)
    let result = ''
    let from = 0
    for (let end = mask.indexOf(';'); end !== -1; end = mask.indexOf(';', end + 1)) {
      const part = mask.slice(from, end)
      const found = [...part.matchAll(/(?:^|\b(?:begin|then|else|loop)\b)\s*(execute|create|alter|drop|comment|grant|revoke)\b/gi)].pop()
      if (found) {
        const start = from + found.index + found[0].length - found[1].length
        const statement = body.slice(start, end)
        const text = /^execute$/i.test(found[1]) ? statement.slice(7) : `$socket_said$${statement}$socket_said$`
        result += `${body.slice(from, start)}insert into pg_catalog.socket_said (sql) values (${text}); execute ${text};`
      } else result += body.slice(from, end + 1)
      from = end + 1
    }
    return `do $socket_block$${result}${body.slice(from)}$socket_block$;`
  }

  class Schema {
    constructor(ref) {
      this.ref = ref
      this.version = null
      this.wanted = null
      this.checked = 0
      this.turn = Promise.resolve()
    }

    /** One at a time: a query never meets a half loaded schema */
    ask(sql) {
      const answer = this.turn.then(async () => {
        await this.refresh(/\bstorage\.buckets\b/i.test(sql))
        if (!this.db) return null
        const results = await this.db.exec(sql)
        const last = [...results].reverse().find((result) => result.fields.length > 0)
        return last?.rows ?? []
      })
      this.turn = answer.catch(() => {})
      return answer
    }

    /** What a block would change, as statements for the server */
    record(block) {
      const said = this.turn.then(async () => {
        await this.refresh(true)
        if (!this.db) return null
        try {
          await this.db.exec(`begin; truncate pg_catalog.socket_said; ${block}`)
          return (await this.db.query('select sql from pg_catalog.socket_said order by id')).rows.map((row) => row.sql)
        } finally {
          await this.db.exec('rollback')
        }
      })
      this.turn = said.catch(() => {})
      return said
    }

    async refresh(now = false) {
      const stale = this.version === null || (this.wanted !== null && this.wanted !== this.version)
      if (!stale && !now && Date.now() - this.checked < 5000) return
      const known = this.version === null ? '' : `?version=${this.version}`
      const response = await send(`${base}/api/platform/pg-meta/${this.ref}/socket-schema${known}`, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.message ?? 'The schema could not be read')
      const news = await response.json()
      this.checked = Date.now()
      if (news.version === this.version) {
        this.version = news.version
        this.wanted = Math.max(this.wanted ?? 0, news.version)
        if (this.db) await this.fill(news)
        return
      }
      await this.load(news)
      // A change may have been made while this was on its way
      this.version = news.version
      this.wanted = Math.max(this.wanted ?? 0, news.version)
    }

    async load(news) {
      if (!this.db) {
        const { PGlite } = await import(`${base}/pglite/index.js`)
        this.db = await PGlite.create()
        await this.db.exec(
          `set client_min_messages = error; set allow_system_table_mods = on;
           create table pg_catalog.socket_sizes (name text primary key, bytes bigint, rows bigint);
           create table pg_catalog.socket_extensions (name name primary key, version text, comment text, schema text);
           alter view pg_catalog.pg_available_extensions rename to socket_had_extensions;
           alter function pg_catalog.pg_available_extensions() rename to socket_had_extensions;
           create view pg_catalog.pg_available_extensions as
             select e.name, e.version as default_version, x.extversion as installed_version, e.comment from
               (select name, version, comment from pg_catalog.socket_extensions union all select 'plpgsql', '1.0', 'PL/pgSQL procedural language') as e
               left join pg_catalog.pg_extension as x on x.extname = e.name;
           create function pg_catalog.pg_available_extensions(out name name, out default_version text, out comment text) returns setof record language sql stable as
             'select e.name, e.default_version, e.comment from pg_catalog.pg_available_extensions as e';
           create table pg_catalog.socket_said (id int generated always as identity, sql text);
           create table pg_catalog.pg_stat_statements (userid oid, dbid oid, queryid bigint, query text, calls bigint, rows bigint,
             total_exec_time float8, total_plan_time float8, mean_plan_time float8, plans bigint, stddev_exec_time float8, mean_exec_time float8, min_exec_time float8, max_exec_time float8, shared_blks_hit bigint, shared_blks_read bigint);`
        )
      } else {
        // The numbers that tables have in Postgres only go up, so a changed schema gets a new one
        await this.db.close()
        this.db = null
        return this.load(news)
      }
      try {
        await this.db.exec(news.sql.join(';\n'))
      } catch {
        // One statement that this Postgres does not take must not cost the others
        for (const statement of news.sql) {
          await this.db.exec(statement).catch((error) => console.debug('[socket] left out of the schema:', error.message, statement.slice(0, 200)))
        }
      }
      // How large the tables are is known on the server
      await this.db
        .exec(
          `create or replace function pg_catalog.pg_total_relation_size(regclass) returns bigint language sql stable as 'select coalesce((select s.bytes from pg_catalog.socket_sizes s join pg_catalog.pg_class c on c.oid = $1 join pg_catalog.pg_namespace n on n.oid = c.relnamespace where s.name = n.nspname || ''.'' || c.relname), 0)::bigint';
           create or replace function pg_catalog.pg_table_size(regclass) returns bigint language sql stable as 'select pg_catalog.pg_total_relation_size($1)';`
        )
        .catch((error) => console.debug('[socket]', error.message))
      await this.fill(news)
    }

    /** The little that is told about what the tables hold: their sizes, and the names of the buckets */
    async fill({ sizes = {}, buckets = [], extensions = [] }) {
      const rows = Object.entries(sizes)
      await this.db
        .query(
          `with new as (select * from jsonb_to_recordset($1::jsonb) as x(id text, name text, public boolean)),
           gone as (delete from storage.buckets where id not in (select id from new))
           insert into storage.buckets (id, name, public) select id, name, public from new
           on conflict (id) do update set name = excluded.name, public = excluded.public`,
          [JSON.stringify(buckets)]
        )
        .catch((error) => console.debug('[socket]', error.message))
      await this.db
        .query(
          `with new as (select * from jsonb_to_recordset($1::jsonb) as x(name text, version text, comment text, schema text)),
           known as (insert into pg_catalog.socket_extensions select * from new on conflict (name) do update set version = excluded.version, comment = excluded.comment),
           gone as (delete from pg_catalog.pg_extension where extname not in (select name from new where schema is not null union all select 'plpgsql'))
           insert into pg_catalog.pg_extension (oid, extname, extowner, extnamespace, extrelocatable, extversion)
           select 9000 + row_number() over (), new.name, 10, n.oid, false, new.version from new join pg_catalog.pg_namespace as n on n.nspname = new.schema
           where not exists (select 1 from pg_catalog.pg_extension as e where e.extname = new.name)`,
          [JSON.stringify(extensions)]
        )
        .catch((error) => console.debug('[socket]', error.message))
      await this.db.query(
        `insert into pg_catalog.socket_sizes select * from jsonb_to_recordset($1::jsonb) as x(name text, bytes bigint, rows bigint)
         on conflict (name) do update set bytes = excluded.bytes, rows = excluded.rows`,
        [JSON.stringify(rows.map(([name, [bytes, count]]) => ({ name, bytes, rows: count })))]
      )
      await this.db.exec(
        `update pg_catalog.pg_class c set reltuples = s.rows from pg_catalog.socket_sizes s, pg_catalog.pg_namespace n
         where n.oid = c.relnamespace and s.name = n.nspname || '.' || c.relname and c.relkind in ('r', 'm')`
      )
    }
  }

  const schemaOf = (ref) => projects.get(ref) ?? projects.set(ref, new Schema(ref)).get(ref)

  const json = (body, status = 200) => new Response(JSON.stringify(body, (_, value) => (typeof value === 'bigint' ? Number(value) : value)), { status, headers: { 'content-type': 'application/json' } })

  const failed = (error) => {
    const text = `ERROR:  ${error.code ?? 'XX000'}: ${error.message}`
    return json({ message: error.message, code: error.code, formattedError: text, error: text }, 400)
  }

  const lists = () => import(`${base}/pglite/lists.js`)

  /** The rows of a query, from this tab where that will do and else from the server */
  const answer = async (schema, sql, ask) => {
    if (typeof sql === 'string' && isCatalogQuery(sql)) {
      try {
        const rows = await schema.ask(sql)
        if (rows !== null) return json(rows)
      } catch (error) {
        console.debug('[socket] the schema in this tab did not answer:', error.message, sql.slice(0, 500))
        return failed(error)
      }
    }
    const split = typeof sql === 'string' && catalog.test(bare(sql)) ? parts(sql) : null
    if (split) {
      const answers = await Promise.all(split.map((part) => answer(schema, part, () => ask(part))))
      const wrong = answers.find((one) => !one.ok)
      return wrong ?? json([Object.assign({}, ...(await Promise.all(answers.map((one) => one.json()))).map((rows) => rows[0]))])
    }
    const block = typeof sql === 'string' ? rewritten(sql) : null
    if (block) {
      try {
        const said = await schema.record(block)
        if (said !== null) sql = said.join(';\n') || 'select 1 where false'
      } catch (error) {
        return failed(error)
      }
    }
    const response = await ask(sql)
    const version = response.headers.get('x-socket-schema')
    if (version !== null) schema.wanted = Math.max(schema.wanted ?? 0, Number(version))
    return response
  }

  /** A browser only starts a .wasm file under its own type, and not every web server knows that type */
  const asProgram = (response) => (response.ok && response.headers.get('content-type') !== 'application/wasm' ? new Response(response.body, { headers: { 'content-type': 'application/wasm' } }) : response)

  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== location.origin) return send(input, init)
    if (/\/pglite\/[\w-]+\.wasm$/.test(url.pathname)) return asProgram(await send(input, init))
    if (base && /^\/(api|auth\/v1)\//.test(url.pathname)) url.pathname = base + url.pathname
    const path = url.pathname.slice(base.length).match(/^\/api\/platform\/pg-meta\/([\w-]+)\/([\w-]+)$/)
    if (!path || path[2] === 'socket-schema') {
      if (url.href === request.url) return send(input, init)
      // A request cannot be given another address, and its body cannot be handed on as a stream
      const body = /^(GET|HEAD)$/.test(request.method) ? undefined : await request.arrayBuffer()
      return send(url, { method: request.method, headers: request.headers, body, signal: request.signal })
    }

    const schema = schemaOf(path[1])
    const post = (body) => send(url, { method: 'POST', headers: request.headers, body, signal: request.signal })
    if (path[2] === 'query') {
      const body = await request.text()
      let sql = null
      try {
        sql = JSON.parse(body).query
      } catch {}
      return answer(schema, sql, (part) => post(part === sql ? body : JSON.stringify({ query: part })))
    }
    const sql = request.method === 'GET' ? (await lists()).listSql(path[2], url.searchParams) : null
    if (sql === null) return send(input, init)
    url.pathname = url.pathname.replace(/[\w-]+$/, 'query')
    url.search = ''
    const headers = new Headers(request.headers)
    headers.set('content-type', 'application/json')
    return answer(schema, sql, () => send(url, { method: 'POST', headers, body: JSON.stringify({ query: sql }), signal: request.signal }))
  }
  window.socketDashboard = { base, isCatalogQuery, schemaOf }
})()

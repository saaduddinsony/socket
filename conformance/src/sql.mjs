// Reads the SQL inside a bundle well enough to compare it. Two databases write the same
// condition in their own way: brackets, casts and capitals differ, and the meaning does not.
// What this cannot read stays as it is written, so that a difference is never hidden.

const OPERATORS = [
  '!~~*', '!~~', '~~*', '~~', '!~*', '!~', '~*', '->>', '#>>', '->', '#>', '#-', '@>', '<@', '?|', '?&', '::', ':=',
  '<=>', '<->', '<#>', '<=', '>=', '<>', '!=', '||', '&&', '=>', '@@',
]

/** @returns {{ kind: 'word'|'text'|'number'|'mark', value: string, at: number, end: number }[]} */
export function tokens(sql) {
  const found = []
  let at = 0
  const add = (kind, value, end) => {
    found.push({ kind, value, at, end })
    at = end
  }
  while (at < sql.length) {
    const rest = sql.slice(at)
    const space = /^(\s+|--[^\n]*|\/\*[\s\S]*?\*\/)/.exec(rest)
    if (space) {
      at += space[0].length
      continue
    }
    const dollar = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest)
    if (dollar) {
      const close = sql.indexOf(dollar[0], at + dollar[0].length)
      const end = close < 0 ? sql.length : close
      add('text', sql.slice(at + dollar[0].length, end), Math.min(sql.length, end + dollar[0].length))
      continue
    }
    const text = /^(e)?'((?:[^'\\]|''|\\[\s\S])*)'/i.exec(rest)
    if (text) {
      const plain = text[1] ? text[2].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\([\s\S])/g, '$1') : text[2]
      add('text', plain.replaceAll("''", "'"), at + text[0].length)
      continue
    }
    const quoted = /^"((?:[^"]|"")*)"/.exec(rest)
    if (quoted) {
      add('word', quoted[1].replaceAll('""', '"'), at + quoted[0].length)
      continue
    }
    const number = /^(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?/i.exec(rest)
    if (number) {
      add('number', number[0].replace(/^(\d+\.\d*?)0+$/, '$1').replace(/\.$/, ''), at + number[0].length)
      continue
    }
    const word = /^[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/.exec(rest)
    if (word) {
      add('word', word[0].toLowerCase(), at + word[0].length)
      continue
    }
    const mark = OPERATORS.find((one) => rest.startsWith(one)) ?? rest[0]
    add('mark', mark, at + mark.length)
  }
  return found
}

/** The statements of a script, each with its tokens */
export function statements(sql) {
  const found = []
  let current = []
  for (const token of tokens(sql)) {
    if (token.kind === 'mark' && token.value === ';') {
      if (current.length > 0) found.push(current)
      current = []
    } else current.push(token)
  }
  if (current.length > 0) found.push(current)
  return found
}

const show = (token) =>
  token.kind === 'text' ? `'${token.value.replaceAll("'", "''")}'` : token.value
/** Tokens as one line */
export const flat = (list) => list.map(show).join(' ')

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

class Unreadable extends Error {}

const SAME = { '!=': '<>', '~~': 'like', '!~~': 'not like', '~~*': 'ilike', '!~~*': 'not ilike' }
const NUMBERS = /^(numeric|decimal|integer|bigint|smallint|int|int2|int4|int8|real|double precision|float4|float8)\b/
const WORDS = /^(text|character varying|varchar|character|name|citext)\b/
/** Words that end an operand: they are never a column here */
const STOP = new Set(['and', 'or', 'as', 'then', 'else', 'end', 'when', 'from', 'where', 'group', 'order', 'limit', 'union', 'having', 'on'])

class Reader {
  /** @param scopes whose columns a name can mean, the nearest last: `{ name, columns }`, and null where nobody knows them */
  constructor(list, scopes = []) {
    this.list = list
    this.at = 0
    this.scopes = scopes
  }
  peek(offset = 0) {
    return this.list[this.at + offset]
  }
  is(value, offset = 0, kind) {
    const token = this.peek(offset)
    return token !== undefined && token.kind !== 'text' && token.value === value && (kind === undefined || token.kind === kind)
  }
  take(value) {
    if (!this.is(value)) return false
    this.at++
    return true
  }
  need(value) {
    if (!this.take(value)) throw new Unreadable(value)
  }

  /** Binary operators: how strongly each one holds on, as Postgres has it */
  operator() {
    const token = this.peek()
    if (!token || token.kind === 'text' || token.kind === 'number') return null
    const { value } = token
    const not = value === 'not'
    const word = not ? this.peek(1)?.value : value
    if (['in', 'like', 'ilike', 'between'].includes(word)) return { name: not ? `not ${word}` : word, size: not ? 2 : 1, level: 6 }
    if (not) return null
    if (value === 'or') return { name: 'or', size: 1, level: 1 }
    if (value === 'and') return { name: 'and', size: 1, level: 2 }
    if (value === 'is') return { name: 'is', size: 1, level: 4 }
    if (token.kind === 'word') return null
    const name = SAME[value] ?? value
    if (['like', 'not like', 'ilike', 'not ilike'].includes(name)) return { name, size: 1, level: 6 }
    if (['=', '<>', '<', '>', '<=', '>='].includes(name)) return { name, size: 1, level: 5 }
    if (['+', '-'].includes(name)) return { name, size: 1, level: 8 }
    if (['*', '/', '%'].includes(name)) return { name, size: 1, level: 9 }
    if (name === '^') return { name, size: 1, level: 10 }
    if (/^[(),.;[\]:]$|^::$|^:=$|^=>$/.test(name)) return null
    return { name, size: 1, level: 7 }
  }

  expression(level = 0) {
    let left
    if (this.take('not')) left = `(not ${this.expression(3)})`
    else left = this.postfix(this.operand())
    for (;;) {
      const next = this.operator()
      if (!next || next.level <= level) return left
      this.at += next.size
      left = this.binary(left, next)
    }
  }

  binary(left, { name, level }) {
    if (name === 'is') {
      const not = this.take('not')
      if (this.take('distinct')) {
        this.need('from')
        const both = `(is distinct ${left} ${this.expression(level)})`
        return not ? `(not ${both})` : both
      }
      const word = this.peek()
      if (!word || !['null', 'true', 'false', 'unknown'].includes(word.value)) throw new Unreadable('is')
      this.at++
      return `(is${not ? ' not' : ''} ${word.value} ${left})`
    }
    if (name.endsWith('between')) {
      const from = this.expression(6)
      this.need('and')
      const to = this.expression(6)
      return name === 'between' ? joined('and', `(>= ${left} ${from})`, `(<= ${left} ${to})`) : joined('or', `(< ${left} ${from})`, `(> ${left} ${to})`)
    }
    if (name === 'in' || name === 'not in') {
      this.need('(')
      const items = this.is('select') ? [this.select()] : this.items(')')
      this.need(')')
      return opposite(name, left, items)
    }
    // "= any (select ...)" is "in (select ...)"
    if (name === '=' && (this.is('any') || this.is('some')) && this.is('(', 1) && this.is('select', 2)) {
      this.at += 2
      const inside = this.select()
      this.need(')')
      return choice('in', left, [inside])
    }
    const many = (name === '=' && (this.is('any') || this.is('some'))) || (name === '<>' && this.is('all'))
    const right = this.expression(level)
    const list = many ? /^(?:any|some|all)\(\(array (.*)\)\)$/s.exec(right) : null
    if (list) return opposite(name === '=' ? 'in' : 'not in', left, JSON.parse(this.lists.get(right)))
    return name === 'and' || name === 'or' ? joined(name, left, right) : `(${name} ${left} ${right})`
  }

  /** Arrays that were written out, by how they look here */
  lists = new Map()

  items(close) {
    const found = []
    if (this.is(close)) return found
    do found.push(this.expression())
    while (this.take(','))
    return found
  }

  type() {
    let text = ''
    const word = this.peek()
    if (word?.kind !== 'word') throw new Unreadable('type')
    while (this.peek()?.kind === 'word' && !STOP.has(this.peek().value)) {
      // "double precision", "character varying", "timestamp with time zone" are one type
      if (text && !/(^|\.)$/.test(text) && !/^(precision|varying|with|without|time|zone)$/.test(this.peek().value)) break
      text += `${text && !text.endsWith('.') ? ' ' : ''}${this.peek().value}`
      this.at++
      if (this.take('.')) text += '.'
    }
    if (this.take('(')) {
      while (!this.take(')')) {
        if (!this.peek()) throw new Unreadable('type')
        this.at++
      }
    }
    while (this.is('[') && this.is(']', 1)) {
      this.at += 2
      text += '[]'
    }
    return TYPES[bare(text)] ?? bare(text)
  }

  postfix(value) {
    for (;;) {
      if (this.take('::')) value = this.cast(value, this.type())
      else if (this.take('[')) {
        value = `${value}[${this.expression()}]`
        this.need(']')
      } else if (this.is('at') && this.is('time', 1) && this.is('zone', 2)) {
        this.at += 3
        value = `(at time zone ${value} ${this.postfix(this.operand())})`
      } else if (this.take('collate')) {
        value = `(collate ${value} ${this.path()})`
      } else return value
    }
  }

  cast(value, type) {
    const text = /^'((?:[^']|'')*)'$/s.exec(value)
    if (text && NUMBERS.test(type) && /^-?\d+(\.\d+)?$/.test(text[1])) return text[1]
    // What a literal is cast to says nothing that the column beside it does not say
    if (text || /^-?[\d.]+$/.test(value) || value === 'null' || value.startsWith('(array ')) return value
    if (WORDS.test(type) && !type.endsWith('[]')) return value
    return `(${value} :: ${type})`
  }

  path() {
    const word = this.peek()
    if (word?.kind !== 'word') throw new Unreadable('name')
    this.at++
    let name = word.value
    while (this.is('.') && (this.peek(1)?.kind === 'word' || this.is('*', 1))) {
      name += `.${this.peek(1).value}`
      this.at += 2
    }
    return name
  }

  operand() {
    const token = this.peek()
    if (!token) throw new Unreadable('end')
    if (token.kind === 'text') {
      this.at++
      return show(token)
    }
    if (token.kind === 'number') {
      this.at++
      return token.value
    }
    if (this.take('-')) {
      const value = this.postfix(this.operand())
      return /^\d/.test(value) ? `-${value}` : `(- ${value})`
    }
    if (this.take('+')) return this.postfix(this.operand())
    if (this.take('(')) {
      const inside = this.is('select') ? this.select() : this.items(')')
      this.need(')')
      if (!Array.isArray(inside)) return inside
      if (inside.length === 0) throw new Unreadable('()')
      return inside.length === 1 ? inside[0] : `(row ${inside.join(' ')})`
    }
    if (token.kind !== 'word' || STOP.has(token.value)) throw new Unreadable(token.value)
    if (token.value === 'case') return this.choices()
    if (this.is('array') && this.is('[', 1)) {
      this.at += 2
      const items = this.items(']')
      this.need(']')
      const text = `(array ${items.join(' ')})`
      for (const word of ['any', 'some', 'all']) this.lists.set(`${word}(${text})`, JSON.stringify(items))
      return text
    }
    if (this.is('exists') && this.is('(', 1)) {
      this.at += 2
      const inside = this.select()
      this.need(')')
      return `exists${inside}`
    }
    if (this.is('cast') && this.is('(', 1)) {
      this.at += 2
      const value = this.expression()
      this.need('as')
      const type = this.type()
      this.need(')')
      return this.cast(value, type)
    }
    const name = this.path()
    if (['current_timestamp', 'now'].includes(name) && !this.is('(')) return 'now()'
    // interval '1 day' is '1 day'::interval
    if (['interval', 'date', 'time', 'timestamp', 'timestamptz', 'uuid', 'jsonb', 'json'].includes(name) && this.peek()?.kind === 'text') return show(this.list[this.at++])
    if (!this.take('(')) return this.column(name)
    if (name === 'array' && this.is('select')) {
      const inside = this.select()
      this.need(')')
      return `array${inside}`
    }
    if (name === 'position') {
      const [what, where] = [this.expression(6), this.take('in') && this.expression()]
      this.need(')')
      return where ? `position(${what} ${where})` : this.fail(name)
    }
    if (name === 'extract') {
      const part = this.peek()
      this.at++
      this.need('from')
      const value = this.expression()
      this.need(')')
      return `extract('${part.value}' ${value})`
    }
    if (this.is('*') && this.is(')', 1)) {
      this.at += 2
      if (this.is('over') || this.is('filter')) throw new Unreadable(name)
      return `${name}(*)`
    }
    if (this.is('distinct') || this.is('select')) throw new Unreadable(name)
    const items = this.items(')')
    this.need(')')
    if (this.is('over') || this.is('filter') || this.is('within')) throw new Unreadable(name)
    return `${bare(name)}(${items.join(' ')})`
  }

  /** "org" and "docs.org" are one column, where "docs" is the table that a bare "org" means */
  fail(name) {
    throw new Unreadable(name)
  }
  column(name) {
    const parts = name.split('.')
    if (parts.length === 3 && parts[0] === 'public') return parts.slice(1).join('.')
    if (parts.length !== 1) return name
    for (const level of [...this.scopes].reverse()) {
      const own = level.filter((one) => one.columns?.has(name))
      if (own.length === 1) return `${own[0].name}.${name}`
      if (own.length > 1 || level.some((one) => !one.columns)) return name
    }
    return name
  }

  choices() {
    this.need('case')
    let text = '(case'
    if (!this.is('when')) text += ` ${this.expression()}`
    while (this.take('when')) {
      const when = this.expression()
      this.need('then')
      text += ` when ${when} then ${this.expression()}`
    }
    if (this.take('else')) text += ` else ${this.expression()}`
    this.need('end')
    return `${text})`
  }

  /** A query inside a condition */
  select() {
    this.need('select')
    const start = this.at
    // What the columns mean is only known once the tables are
    for (let depth = 0; this.peek(); this.at++) {
      if (depth === 0 && (this.is(')') || this.is('from'))) break
      if (this.is('(')) depth++
      if (this.is(')')) depth--
      // extract(year from ...) stands in brackets, and so does not count
    }
    const level = []
    this.scopes = [...this.scopes, level]
    const from = this.take('from') ? ` from ${this.tables(level)}` : ''
    const after = this.at
    this.at = start
    const items = []
    if (!this.is('from') && !this.is(')')) {
      if (this.is('distinct') || this.is('all')) throw new Unreadable('distinct')
      do {
        items.push(this.is('*') ? (this.at++, '*') : this.expression())
        // Nobody can see what the column of such a query is called
        if (this.take('as')) this.path()
      } while (this.take(','))
    }
    if (from ? !this.is('from') : this.at !== after) throw new Unreadable('select')
    this.at = after
    let text = `(select ${items.join(', ')}${from}`
    if (this.take('where')) text += ` where ${this.expression()}`
    if (this.is('order') && this.is('by', 1)) {
      this.at += 2
      const by = []
      do {
        const value = this.expression()
        by.push(this.take('desc') ? `${value} desc` : (this.take('asc'), value))
        if (this.is('nulls')) throw new Unreadable('nulls')
      } while (this.take(','))
      text += ` order by ${by.join(', ')}`
    }
    if (this.take('limit')) text += ` limit ${this.expression()}`
    this.scopes = this.scopes.slice(0, -1)
    text += ')'
    const word = this.peek()?.value
    if (!['union', 'except', 'intersect'].includes(word) || this.peek().kind !== 'word') return text
    this.at++
    return `(select ${text} ${word}${this.take('all') ? ' all' : ''} ${this.select()})`
  }

  /** What stands after "from" */
  tables(level) {
    let text = this.joins(level)
    while (this.take(',')) text += `, ${this.joins(level)}`
    return text
  }
  joins(level) {
    let text = this.source(level)
    for (;;) {
      let kind = ''
      const word = this.peek()?.kind === 'word' ? this.peek().value : ''
      if (['left', 'right', 'full'].includes(word)) {
        kind = `${word} `
        this.at++
        this.take('outer')
      } else if (word === 'cross') {
        kind = 'cross '
        this.at++
      } else if (word === 'inner') this.at++
      else if (word !== 'join') return text
      this.need('join')
      text += ` ${kind}join ${this.source(level)}`
      if (this.take('on')) text += ` on ${this.expression()}`
    }
  }
  source(level) {
    if (this.take('(')) {
      if (this.is('select')) throw new Unreadable('from')
      const inside = this.joins(level)
      this.need(')')
      return inside
    }
    const name = bare(this.path())
    const call = this.take('(')
    let text = name
    if (call) {
      text += `(${this.items(')').join(' ')})`
      this.need(')')
    }
    const named = this.take('as')
    const word = this.peek()
    const other = word?.kind === 'word' && (named || !/^(where|join|left|right|full|inner|cross|on|limit|group|order|having|union|except|intersect|window|for|offset|fetch|with|natural|using|tablesample)$/.test(word.value))
    const called = other ? this.path() : name.split('.').at(-1)
    let columns = call ? null : (this.known?.get(name.includes('.') ? name : `public.${name}`) ?? null)
    if (this.take('(')) {
      const list = this.items(')').map((one) => one.split('.').at(-1))
      this.need(')')
      columns = new Set(list)
    }
    // "unnest(tags) tag" has one column, and that is called "tag" too
    if (call && columns === null && /^(unnest|jsonb?_array_elements(_text)?|regexp_split_to_table|string_to_table|generate_series)$/.test(name)) columns = new Set([/^json/.test(name) && !other ? 'value' : called])
    level.push({ name: called, columns })
    return called === name ? text : `${text} ${called}`
  }
}

const opposite = (name, left, items) => (name === 'not in' && (items.length > 1 || items[0].startsWith('(select')) ? `(not ${choice('in', left, items)})` : choice(name, left, items))

const bare = (name) => name.replace(/^(pg_catalog|public)\./, '')

/** "a and (b and c)" is "a and b and c" */
const joined = (word, left, right) => {
  const inside = (text) => (text.startsWith(`(${word} `) ? text.slice(word.length + 2, -1) : text)
  return `(${word} ${inside(left)} ${inside(right)})`
}

const choice = (name, left, items) =>
  items.length === 1 && !items[0].startsWith('(select')
    ? `(${name === 'in' ? '=' : '<>'} ${left} ${items[0]})`
    : `(${name} ${left} ${items.join(' ')})`

/**
 * @param {{ table?: string, known?: Map<string, Set<string>> }} [about] the table that the
 *   condition belongs to, and the columns of every table: "public.docs" and its names
 */
function read(list, { table, known } = {}) {
  const own = table && known?.get(table)
  const reader = new Reader(list, own ? [[{ name: table.split('.').at(-1), columns: own }]] : [])
  reader.known = known
  const value = reader.is('select') ? reader.select() : reader.expression()
  if (reader.peek()) throw new Unreadable(reader.peek().value)
  return value
}

/** A condition in one way of writing, or its own words when it cannot be read */
export function condition(sql, about) {
  if (sql === null || sql === undefined) return null
  return reading(tokens(String(sql)), about)
}

const split = (list, mark) => {
  const parts = [[]]
  let depth = 0
  for (const token of list) {
    if (token.kind === 'mark') {
      if (token.value === '(' || token.value === '[') depth++
      if (token.value === ')' || token.value === ']') depth--
      if (token.value === mark && depth === 0) {
        parts.push([])
        continue
      }
    }
    parts.at(-1).push(token)
  }
  return parts
}

/** The place of the bracket that closes the one at `open` */
const closing = (list, open) => {
  let depth = 0
  for (let at = open; at < list.length; at++) {
    if (list[at].kind !== 'mark') continue
    if (list[at].value === '(') depth++
    if (list[at].value === ')' && --depth === 0) return at
  }
  return -1
}

const reading = (list, about) => {
  try {
    return read(list, about)
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error
    while (list[0]?.value === '(' && list[0].kind === 'mark' && closing(list, 0) === list.length - 1) list = list.slice(1, -1)
    return `as written: ${flat(list)}`
  }
}

/** "check (...)" */
export function check(sql, about) {
  const list = tokens(String(sql ?? ''))
  return reading(list[0]?.value === 'check' ? list.slice(1) : list, about)
}

/** An index without its name: how it is kept, what it is on, and which rows are in it */
export function index(sql) {
  const list = tokens(String(sql ?? ''))
  const open = list.findIndex((token) => token.kind === 'mark' && token.value === '(')
  const close = closing(list, open)
  if (open < 0 || close < 0) return `as written: ${flat(list)}`
  const head = list.slice(0, open)
  const method = head.findIndex((token) => token.value === 'using')
  const parts = split(list.slice(open + 1, close), ',').map((part) => {
    const reader = new Reader(part)
    try {
      const value = reader.postfix(reader.operand())
      const rest = flat(part.slice(reader.at)).replace(/^asc\b ?/, '').replace(/^(nulls last|desc nulls first)$/, (text) => (text === 'nulls last' ? '' : 'desc'))
      return rest ? `${value} ${rest}` : value
    } catch {
      return flat(part)
    }
  })
  const rest = list.slice(close + 1)
  const where = rest.findIndex((token) => token.value === 'where')
  const options = flat(where < 0 ? rest : rest.slice(0, where))
  return [
    head.some((token) => token.value === 'unique') ? 'unique' : '',
    method < 0 ? 'btree' : (head[method + 1]?.value ?? 'btree'),
    `(${parts.join(', ')})`,
    options,
    where < 0 ? '' : `where ${reading(rest.slice(where + 1))}`,
  ]
    .filter(Boolean)
    .join(' ')
}

// ---------------------------------------------------------------------------
// What only stands in schema/postgres.sql
// ---------------------------------------------------------------------------

const TYPES = {
  int: 'integer', int4: 'integer', int8: 'bigint', int2: 'smallint', bool: 'boolean', varchar: 'character varying',
  decimal: 'numeric', float8: 'double precision', float4: 'real', timestamptz: 'timestamp with time zone',
  timestamp: 'timestamp without time zone', timetz: 'time with time zone', time: 'time without time zone', char: 'character',
}

/** A type as Postgres prints it. What is in its brackets counts. */
export function type(sql) {
  const list = tokens(String(sql ?? ''))
  let text = flat(list).replace(/ ?([().,[\]]) ?/g, '$1').replace(/\)(?=[a-z])/g, ') ').replace(/^(pg_catalog|public)\./, '')
  const first = /^[a-z0-9]+/.exec(text)?.[0]
  if (first && TYPES[first] && !/^(time|timestamp)(\(\d\))? with/.test(text)) text = text.replace(first, TYPES[first])
  return text
}

const ALWAYS = new Set(['anon', 'authenticated', 'public'])
const ROWS = ['select', 'insert', 'update', 'delete']

/**
 * Functions, views and triggers, and who may do what. Everything else in the file is also in
 * the other files of a bundle.
 * @param {Map<string, Set<string>>} [known] the columns of every table
 */
export function objects(sql, known) {
  const functions = new Map()
  const views = new Map()
  const triggers = new Map()
  const rights = new Map()
  const right = (name, role) => {
    if (!rights.has(name)) rights.set(name, new Map())
    const roles = rights.get(name)
    if (!roles.has(role)) roles.set(role, new Set())
    return roles.get(role)
  }

  for (const list of statements(sql)) {
    const words = list.map((token) => (token.kind === 'text' ? null : token.value))
    let at = 0
    if (words[0] === 'create') {
      at = words[1] === 'or' && words[2] === 'replace' ? 3 : 1
      if (words[at] === 'function' || words[at] === 'procedure') readFunction(list, at, functions)
      else if (words[at] === 'materialized' || words[at] === 'view' || words[at] === 'recursive') readView(list, words, at, views, { sql, known })
      else if (words[at] === 'trigger' || (words[at] === 'constraint' && words[at + 1] === 'trigger')) readTrigger(list, words, at, triggers)
    } else if (words[0] === 'grant' || words[0] === 'revoke') {
      const on = words.indexOf('on')
      const to = words.lastIndexOf(words[0] === 'grant' ? 'to' : 'from')
      if (on < 0 || to < on) continue
      const kind = ['table', 'function', 'procedure', 'schema', 'sequence', 'type', 'all', 'language', 'foreign', 'database'].includes(words[on + 1]) ? words[on + 1] : 'table'
      if (!['table', 'function', 'procedure', 'schema'].includes(kind)) continue
      const target = list.slice(on + (words[on + 1] === kind ? 2 : 1), to)
      const roles = split(list.slice(to + 1), ',').map((part) => part[0]?.value).filter((role) => ALWAYS.has(role))
      const wanted = split(list.slice(1, on), ',').map(flat)
      for (const one of kind === 'table' || kind === 'schema' ? split(target, ',') : [target]) {
        const name = kind === 'schema' ? `schema ${one[0]?.value}` : kind === 'table' ? `table ${pathOf(one)}` : `function ${signature(one)}`
        for (const role of roles) {
          const has = right(name, role)
          for (const item of wanted) {
            const all = /^all( privileges)?$/.test(item)
            const these = kind === 'table' ? (all ? ROWS : [item.replace(/ ?([(),]) ?/g, '$1')]) : [kind === 'schema' ? 'usage' : 'execute']
            for (const each of these) {
              if (kind === 'table' && /^(truncate|references|trigger|maintain)$/.test(each)) continue
              if (words[0] === 'grant') has.add(each)
              else if (all) has.clear()
              else has.delete(each)
            }
            // Everybody may run a function until somebody says otherwise
            if (kind !== 'table' && kind !== 'schema' && role === 'public' && words[0] === 'revoke') has.add('closed')
          }
        }
      }
    }
  }
  return { functions, views, triggers, rights: settled(rights, functions) }
}

const pathOf = (list) => list.filter((token) => token.value !== '.').map((token) => token.value).join('.')

/** "app.twice(integer)": the names and defaults of what goes in are no part of it */
function signature(list) {
  const open = list.findIndex((token) => token.kind === 'mark' && token.value === '(')
  if (open < 0) return pathOf(list)
  return `${pathOf(list.slice(0, open))}(${inputs(list.slice(open + 1, closing(list, open))).map((one) => one.type).join(', ')})`
}

function inputs(list) {
  return split(list, ',')
    .filter((part) => part.length > 0)
    .map((part) => {
      const cut = part.findIndex((token) => token.kind !== 'text' && (token.value === 'default' || token.value === '='))
      const fallback = cut < 0 ? null : reading(part.slice(cut + 1))
      let words = cut < 0 ? part : part.slice(0, cut)
      const mode = ['in', 'out', 'inout', 'variadic'].includes(words[0]?.value) ? words[0].value : 'in'
      if (words[0]?.value === mode) words = words.slice(1)
      // A name stands before the type. Alone, or as the start of "double precision", it is the type.
      const named = words.length > 1 && !/^(double|character|timestamp|time|bit|national|interval)$/.test(words[0].value) && words[1].kind === 'word'
      return { mode, name: named ? words[0].value : '', type: type(flat(named ? words.slice(1) : words)), fallback }
    })
    .filter((one) => one.mode !== 'out')
}

function readFunction(list, at, functions) {
  const open = list.findIndex((token) => token.kind === 'mark' && token.value === '(')
  const close = closing(list, open)
  if (open < 0 || close < 0) return
  const name = signature(list.slice(at + 1, close + 1))
  const facts = { inputs: inputs(list.slice(open + 1, close)).map((one) => [one.mode === 'in' ? '' : one.mode, one.name, one.type, one.fallback === null ? '' : `default ${one.fallback}`].filter(Boolean).join(' ')).join(', ') }
  const settings = []
  let changes = 'volatile'
  let definer = false
  let strict = false
  const rest = list.slice(close + 1)
  const word = (index) => (rest[index]?.kind === 'text' ? null : rest[index]?.value)
  const ends = (index) => ['language', 'immutable', 'stable', 'volatile', 'security', 'strict', 'called', 'set', 'cost', 'rows', 'parallel', 'as', 'leakproof', 'not', 'begin', 'return', 'window', 'support', undefined].includes(word(index))
  for (let index = 0; index < rest.length; ) {
    const now = word(index)
    if (now === 'returns' && word(index + 1) !== 'null') {
      let end = index + 1
      let depth = 0
      while (end < rest.length && (depth > 0 || !ends(end))) {
        if (word(end) === '(') depth++
        if (word(end) === ')') depth--
        end++
      }
      const what = rest.slice(index + 1, end)
      const many = what[0]?.value === 'setof'
      facts.returns = what[0]?.value === 'table' ? flat(what) : `${many ? 'setof ' : ''}${type(flat(many ? what.slice(1) : what))}`
      index = end
    } else if (now === 'language') {
      facts.language = rest[index + 1]?.value.toLowerCase()
      index += 2
    } else if (['immutable', 'stable', 'volatile'].includes(now)) {
      changes = now
      index++
    } else if (now === 'security') {
      definer = word(index + 1) === 'definer'
      index += 2
    } else if (now === 'strict') {
      strict = true
      index++
    } else if (now === 'returns') {
      strict = true
      index += 6
    } else if (now === 'set') {
      let end = index + 1
      while (end < rest.length && (end < index + 4 || word(end) === ',' || word(end - 1) === ',')) end++
      settings.push(rest.slice(index + 1, end).map((token) => (token.value === 'to' ? '=' : token.value === '' ? "''" : token.value)).join(' ').replace(/ ?, ?/g, ', '))
      index = end
    } else if (now === 'as') {
      facts.body = rest[index + 1]?.value.trim()
      index = rest.length
    } else if (now === 'begin' || now === 'return') {
      facts.body = flat(rest.slice(index))
      index = rest.length
    } else index++
  }
  functions.set(name, { ...facts, changes, runs: definer ? 'as its owner' : 'as the caller', strict, settings: settings.sort().join('; ') })
}

function readView(list, words, at, views, { sql, known }) {
  const kept = words[at] === 'materialized'
  const name = words.indexOf('view') + 1
  const as = words.indexOf('as')
  if (name < 1 || as < 0) return
  let end = name + 1
  while (words[end] === '.') end += 2
  const query = list.slice(as + 1)
  const last = query.length - 3
  const data = query[last]?.value === 'with' || (query.at(-1)?.value === 'data' && query.at(-3)?.value === 'with')
  const own = data ? query.slice(0, last) : query
  views.set(pathOf(list.slice(name, end)), { kind: kept ? 'materialized view' : 'view', options: flat(list.slice(end, as)).replace(/'/g, ''), query: reading(own, { known }), text: sql.slice(own[0]?.at, own.at(-1)?.end) })
}

function readTrigger(list, words, at, triggers) {
  const name = words[words.indexOf('trigger', at) + 1]
  const on = words.indexOf('on')
  let end = on + 2
  while (words[end] === '.') end += 2
  const table = pathOf(list.slice(on + 1, end))
  const when = words.indexOf('when', end)
  const run = words.indexOf('execute', end)
  if (on < 0 || run < 0) return
  const call = list.slice(run + 2)
  const before = list.slice(words.indexOf('trigger', at) + 2, on)
  const events = flat(before.slice(before[0]?.value === 'instead' ? 2 : 1)).split(' or ').map((one) => one.replace(/ , /g, ', ')).sort().join(' or ')
  triggers.set(`${table}.${name}`, {
    fires: `${before[0]?.value === 'instead' ? 'instead of' : before[0]?.value} ${events}`,
    for: /\brow\b/.test(flat(list.slice(end, when < 0 ? run : when))) ? 'each row' : 'each statement',
    when: when < 0 ? null : reading(list.slice(when + 1, run)),
    runs: flat(call).replace(/ ?([().,]) ?/g, '$1'),
  })
}

/** What a visitor and a signed-in user may do. Nobody else is told apart. */
function settled(rights, functions) {
  const found = new Map()
  for (const name of functions.keys()) if (!rights.has(`function ${name}`)) rights.set(`function ${name}`, new Map())
  for (const [name, roles] of rights) {
    const all = roles.get('public') ?? new Set()
    const open = name.startsWith('function ') && !all.has('closed') ? ['execute'] : []
    const of = (role) => [...new Set([...open, ...all, ...(roles.get(role) ?? [])])].filter((one) => one !== 'closed').sort().join(', ') || 'nothing'
    found.set(name, { anon: of('anon'), authenticated: of('authenticated') })
  }
  return found
}

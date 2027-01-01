import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { SECRET_COLUMN } from './copilot/safe-text'
import {
  CLOSED_TABLES,
  SERVICE_UNDERSCORE_SCHEMAS,
  SOCKET_OWN_UNDERSCORE_SCHEMAS,
  TAINTED_VIEWS_CTE,
  USERS_CLOSED_COLUMNS,
} from './read-scope-shared'

// The read-only logins close named service schemas rather than every `^_` schema, so a user's own
// underscore schema stays readable. That means every underscore schema Socket itself creates has to
// be on the list, or it would be left open. This walks Socket's own source for CREATE SCHEMA _… and
// fails if one is missing — so adding a new internal schema without listing it breaks the build.
const SOURCE_ROOTS = ['lib', 'volumes', 'provisioner']
const CREATE_SCHEMA = /create\s+schema\s+(?:if\s+not\s+exists\s+)?"?(_[a-z0-9_]+)"?/gi

function sourceFiles(root: string): string[] {
  const abs = path.join(process.cwd(), root)
  let entries: string[]
  try {
    entries = readdirSync(abs)
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === '.next' || entry === 'dist') continue
    const full = path.join(abs, entry)
    const rel = path.join(root, entry)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(rel))
    else if (/\.(ts|tsx|sql|mjs|js)$/.test(entry) && !/\.test\./.test(entry)) out.push(full)
  }
  return out
}

describe('read-only scope: internal schemas', () => {
  it('lists every underscore schema Socket declares it creates', () => {
    for (const schema of SOCKET_OWN_UNDERSCORE_SCHEMAS) {
      expect(SERVICE_UNDERSCORE_SCHEMAS).toContain(schema)
    }
  })

  it('has every underscore schema our code creates on the closed list', () => {
    const found = new Set<string>()
    for (const root of SOURCE_ROOTS) {
      for (const file of sourceFiles(root)) {
        const text = readFileSync(file, 'utf8')
        for (const match of text.matchAll(CREATE_SCHEMA)) found.add(match[1])
      }
    }
    const missing = [...found].filter((s) => !SERVICE_UNDERSCORE_SCHEMAS.includes(s as never))
    expect(missing, `underscore schemas our code creates but does not close: ${missing.join(', ')}`).toEqual(
      []
    )
  })

  it('every named closed column of auth.users is caught by the secret-column pattern', () => {
    for (const column of USERS_CLOSED_COLUMNS) {
      expect(SECRET_COLUMN.test(column)).toBe(true)
    }
  })

  it('closes the workflow approvals table (even before it exists)', () => {
    // The table ships in a later release; listing it now means a view or a grant over it is closed to
    // read-only logins the moment it appears, and a name with no table yet matches no row, so the scans
    // that use this list raise nothing while it is absent.
    expect(CLOSED_TABLES).toContain('ai.workflow_approvals')
  })
})

describe('read-only scope: view taint', () => {
  // The CTE classifies which views/matviews hand closed data to a read-only login. It has no leading
  // WITH; both callers prepend `WITH RECURSIVE`. These guard its structure so an accidental edit that
  // drops the invoker exception or an origin branch is caught here rather than in a database.
  it('ends in a socket_tainted relation and keeps the origin and invoker branches', () => {
    expect(TAINTED_VIEWS_CTE).toContain('socket_tainted(oid) AS')
    expect(TAINTED_VIEWS_CTE).toContain('socket_origin(oid) AS')
    // a security_invoker view never originates taint; the flag is read with pg_options_to_table + a
    // boolean cast, so true/on/1/yes all count (not only the literal "true")
    expect(TAINTED_VIEWS_CTE).toContain('pg_options_to_table')
    expect(TAINTED_VIEWS_CTE).toContain("option_value::boolean")
    expect(TAINTED_VIEWS_CTE).toContain('NOT IN (SELECT oid FROM socket_invoker)')
    // a materialized view that reaches closed data is an origin whatever the invoker flags below it
    expect(TAINTED_VIEWS_CTE).toContain('socket_tainted_matview')
    // a whole-row reference (row_to_json, row cast, bare row Var) is caught by the Var with attribute 0
    // in the rule's node tree, which a per-column pg_depend scan misses
    expect(TAINTED_VIEWS_CTE).toContain('socket_wholerow')
    expect(TAINTED_VIEWS_CTE).toContain(":varattno 0 ")
    // refobjsubid 0 alone is NOT treated as all-columns (count(*) leaves it without a row Var)
    expect(TAINTED_VIEWS_CTE).not.toContain('ref_col = 0')
    // a stored generated column sourced from a closed column is itself closed
    expect(TAINTED_VIEWS_CTE).toContain('attgenerated')
  })
})

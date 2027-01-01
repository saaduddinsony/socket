// Reading a pg_dump line by line while knowing what is code and what is not.
//
// A dump's SQL is interrupted by things that look like code but are not: a single-quoted string, a
// `--` comment, and a dollar-quoted function body can each hold a `$$`, a `;`, or the words
// "grant ... to anon", and a double-quoted identifier can hold a `'`. Both the restore filter (which
// drops or rewrites certain top-level statements) and the dump scanner (which decides whether a load
// states API-role grants) have to skip those, or they mistake one for the other. They share this.

// The state carried between lines: a dollar-quoted body that is open (its tag), or a single-quoted
// string that is open. Only one is ever set at a time. A `--` comment and a double-quoted identifier
// never span lines, so they need no carried state.
export type ScanState = { body: string | null; inString: boolean }

export const TOP_LEVEL: ScanState = { body: null, inString: false }

/**
 * Read one line starting in state `st` and return the code it contains, with strings, `--` comments
 * and dollar-quoted bodies removed, and the state at the line's end. Double-quoted identifiers are
 * kept in the code (so a role written "anon" is still matched), but their quotes are jumped over, so a
 * `'` inside one (a table named "it's") does not open a string. `''` inside a string and `""` inside
 * an identifier are escaped quotes and do not close it.
 */
export function readCode(line: string, st: ScanState): { code: string; st: ScanState } {
  let body = st.body
  let inString = st.inString
  let code = ''
  let i = 0
  while (i < line.length) {
    if (body !== null) {
      const at = line.indexOf(body, i)
      if (at === -1) return { code, st: { body, inString: false } }
      i = at + body.length
      body = null
      continue
    }
    if (inString) {
      const q = line.indexOf("'", i)
      if (q === -1) return { code, st: { body: null, inString: true } }
      if (line[q + 1] === "'") { i = q + 2; continue } // '' is an escaped quote, string continues
      i = q + 1
      inString = false
      continue
    }
    const two = line.slice(i, i + 2)
    if (two === '--') return { code, st: { body: null, inString: false } } // comment to end of line
    const ch = line[i]
    if (ch === "'") { inString = true; i++; continue }
    if (ch === '"') {
      // A double-quoted identifier: keep it in the code but step over it, so a ' inside is not a string.
      let j = i + 1
      code += '"'
      while (j < line.length) {
        if (line[j] === '"') {
          if (line[j + 1] === '"') { code += '""'; j += 2; continue } // "" is an escaped quote
          code += '"'
          j++
          break
        }
        code += line[j]
        j++
      }
      i = j
      continue
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_0-9]*\$/.exec(line.slice(i))
      if (m) { body = m[0]; i += m[0].length; continue }
    }
    code += ch
    i++
  }
  return { code, st: { body, inString } }
}

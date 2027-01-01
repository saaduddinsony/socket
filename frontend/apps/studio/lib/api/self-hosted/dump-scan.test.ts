import { describe, expect, it } from 'vitest'

import { readCode, TOP_LEVEL, type ScanState } from './dump-scan'

const codeOf = (sql: string) => {
  let state: ScanState = TOP_LEVEL
  const code = sql.split('\n').map((line) => {
    const read = readCode(line, state)
    state = read.st
    return read.code
  })
  return { code, state }
}

describe('readCode', () => {
  it('leaves out texts, comments and bodies, and keeps names in quotes', () => {
    expect(codeOf(`GRANT ALL ON "it's -- a $$ name" TO "anon"; -- to everyone`).code).toEqual([
      `GRANT ALL ON "it's -- a $$ name" TO "anon"; `,
    ])
    expect(codeOf(`SELECT 'it''s $$', "say ""hi""", 1;`).code).toEqual([`SELECT , "say ""hi""", 1;`])
    expect(codeOf('AS $_$ GRANT $$ x $$ TO anon; $_$;').code).toEqual(['AS ;'])
  })

  it('carries an open body or text on to the next lines', () => {
    const sql = ['AS $f$', "it's a line", '$f$;', "IS 'one", '$$ two', "three';", 'SELECT 1;']
    expect(codeOf(sql.join('\n'))).toEqual({
      code: ['AS ', '', ';', 'IS ', '', ';', 'SELECT 1;'],
      state: TOP_LEVEL,
    })
    expect(codeOf('AS $f$\nhalf').state).toEqual({ body: '$f$', inString: false })
    expect(codeOf("IS 'half").state).toEqual({ body: null, inString: true })
  })

  it('takes a parameter for what it is', () => {
    expect(codeOf('SELECT $1, $2;').code).toEqual(['SELECT $1, $2;'])
  })
})

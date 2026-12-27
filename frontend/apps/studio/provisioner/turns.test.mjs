import { describe, expect, it } from 'vitest'

import { createTurns } from './turns.mjs'

describe('turns', () => {
  it('lets one in at a time, for each key on its own', () => {
    const turns = createTurns()
    const done = turns.take('shop')
    expect(done).toBeTypeOf('function')
    expect(turns.take('shop')).toBeNull()
    expect(turns.take('blog')).toBeTypeOf('function')
    done()
    expect(turns.take('shop')).toBeTypeOf('function')
  })
})

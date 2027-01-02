import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'

import { alone, isChanging } from './turns'

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('taking turns with the keys of a project', () => {
  it('waits for the change before, also when that one fails, and keeps its own project', async () => {
    const said: string[] = []
    const project = new AsyncLocalStorage<string>()
    const change = project.run('a change', () =>
      alone('one', async () => {
        said.push('change starts')
        await later(20)
        said.push('change ends')
        throw new Error('a service did not take the keys')
      })
    )
    const check = project.run('the check', () =>
      alone('one', async () => {
        said.push(`${project.getStore()} starts`)
        return true
      })
    )
    const other = alone('two', async () => void said.push('another project'))
    expect(isChanging('one')).toBe(true)
    await expect(change).rejects.toThrow('did not take')
    expect(await check).toBe(true)
    await other
    expect(said).toEqual(['change starts', 'another project', 'change ends', 'the check starts'])
    await later(0)
    expect(isChanging('one')).toBe(false)
  })
})

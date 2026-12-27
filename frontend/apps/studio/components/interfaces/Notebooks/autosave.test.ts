import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAutosave } from './autosave'

class Conflict extends Error {}

const setup = (save: (draft: string, version: number) => Promise<{ version: number }>) => {
  const statuses: string[] = []
  const autosave = createAutosave<string>({
    version: 1,
    save,
    isConflict: (error) => error instanceof Conflict,
    onStatus: (status) => statuses.push(status),
    delay: 100,
  })
  return { autosave, statuses }
}

describe('createAutosave', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('saves once, a moment after the last change', async () => {
    const save = vi.fn(async (_: string, version: number) => ({ version: version + 1 }))
    const { autosave, statuses } = setup(save)
    autosave.change('a')
    await vi.advanceTimersByTimeAsync(60)
    autosave.change('ab')
    await vi.advanceTimersByTimeAsync(60)
    expect(save).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60)
    expect(save.mock.calls).toEqual([['ab', 1]])
    expect(statuses).toEqual(['unsaved', 'unsaved', 'saving', 'saved'])
    expect(autosave.hasUnsavedChanges()).toBe(false)
  })

  it('saves a change made during a save, over the version that save made', async () => {
    let finish = () => {}
    const save = vi.fn(
      (_: string, version: number) =>
        new Promise<{ version: number }>((resolve) => {
          finish = () => resolve({ version: version + 1 })
        })
    )
    const { autosave } = setup(save)
    autosave.change('a')
    await vi.advanceTimersByTimeAsync(100)
    autosave.change('b')
    await vi.advanceTimersByTimeAsync(500)
    expect(save).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(save.mock.calls).toEqual([
      ['a', 1],
      ['b', 2],
    ])
    expect(autosave.hasUnsavedChanges()).toBe(true)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(autosave.hasUnsavedChanges()).toBe(false)
  })

  it('keeps the change when a save fails, and saves it with the next one', async () => {
    const save = vi
      .fn<(draft: string, version: number) => Promise<{ version: number }>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ version: 2 })
    const { autosave, statuses } = setup(save)
    autosave.change('a')
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses.at(-1)).toBe('error')
    expect(autosave.hasUnsavedChanges()).toBe(true)
    await autosave.flush()
    expect(save.mock.calls).toEqual([
      ['a', 1],
      ['a', 1],
    ])
    expect(statuses.at(-1)).toBe('saved')
  })

  it('stops at a conflict until told which copy to keep', async () => {
    const save = vi
      .fn<(draft: string, version: number) => Promise<{ version: number }>>()
      .mockRejectedValueOnce(new Conflict('changed'))
      .mockResolvedValue({ version: 8 })
    const { autosave, statuses } = setup(save)
    autosave.change('mine')
    await vi.advanceTimersByTimeAsync(100)
    expect(statuses.at(-1)).toBe('conflict')
    autosave.change('mine, longer')
    await vi.advanceTimersByTimeAsync(1000)
    expect(save).toHaveBeenCalledTimes(1)
    await autosave.overwrite(7)
    expect(save).toHaveBeenLastCalledWith('mine, longer', 7)
    expect(statuses.at(-1)).toBe('saved')
  })
})

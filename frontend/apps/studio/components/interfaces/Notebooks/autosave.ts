export type SaveStatus = 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict'

interface AutosaveOptions<Draft> {
  /** The version that is open. Every save says which version it replaces. */
  version: number
  save: (draft: Draft, version: number) => Promise<{ version: number }>
  /** True for the answer that says somebody else saved first */
  isConflict: (error: unknown) => boolean
  onStatus: (status: SaveStatus, message?: string) => void
  delay?: number
}

/**
 * Saves a draft a moment after the last change, one save at a time, and never drops a
 * change that was made while a save was on its way. After a conflict it stops, until the
 * person says which copy to keep.
 */
export function createAutosave<Draft>(options: AutosaveOptions<Draft>) {
  const { save, isConflict, onStatus, delay = 800 } = options
  let version = options.version
  let pending: { draft: Draft } | undefined
  let current: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const attempt = async () => {
    while (pending && !stopped) {
      const { draft } = pending
      pending = undefined
      onStatus('saving')
      try {
        version = (await save(draft, version)).version
      } catch (error) {
        pending ??= { draft }
        stopped = isConflict(error)
        onStatus(stopped ? 'conflict' : 'error', error instanceof Error ? error.message : undefined)
        return
      }
    }
    if (!stopped) onStatus('saved')
  }

  const flush = async () => {
    clearTimeout(timer)
    timer = undefined
    if (current) await current
    if (!pending || stopped) return
    current = attempt()
    await current
    current = undefined
  }

  return {
    change(draft: Draft) {
      pending = { draft }
      if (stopped) return
      if (!current) onStatus('unsaved')
      clearTimeout(timer)
      timer = setTimeout(flush, delay)
    },
    flush,
    hasUnsavedChanges: () => !!pending || !!current,
    /** After a conflict: save this copy over the newer one, whose version is given */
    async overwrite(newVersion: number) {
      version = newVersion
      stopped = false
      await flush()
    },
    stop() {
      clearTimeout(timer)
      stopped = true
    },
  }
}

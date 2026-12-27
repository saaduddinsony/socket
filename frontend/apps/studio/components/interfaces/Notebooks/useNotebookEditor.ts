import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'

import { createAutosave, type SaveStatus } from './autosave'
import type { CellRun } from './Notebook.utils'
import {
  getNotebook,
  notebookKeys,
  runNotebookCell,
  saveNotebook,
} from '@/data/notebooks/notebooks-query'
import { suggestChart, type Notebook, type NotebookCell } from '@/lib/notebooks/notebook'
import { ResponseError } from '@/types'

type Draft = Pick<Notebook, 'name' | 'description' | 'cells'>

/** The open notebook: what is on the page, saving it, and running its queries. */
export function useNotebookEditor(projectRef: string, notebook: Notebook) {
  const queryClient = useQueryClient()
  const { id } = notebook

  const [draft, setDraft] = useState<Draft>({
    name: notebook.name,
    description: notebook.description,
    cells: notebook.cells,
  })
  const draftRef = useRef(draft)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved')
  const [saveError, setSaveError] = useState<string>()

  const [autosave] = useState(() =>
    createAutosave<Draft>({
      version: notebook.version,
      save: (next, version) =>
        // An empty name is a name being typed, so the last good one stays until then
        saveNotebook(projectRef, id, {
          ...next,
          name: next.name.trim() || notebook.name,
          version,
        }),
      isConflict: (error) => error instanceof ResponseError && error.code === 409,
      onStatus: (status, message) => {
        setSaveStatus(status)
        setSaveError(message)
      },
    })
  )

  const change = useCallback(
    (update: (current: Draft) => Draft) => {
      const next = update(draftRef.current)
      if (next === draftRef.current) return
      draftRef.current = next
      setDraft(next)
      autosave.change(next)
    },
    [autosave]
  )
  const setCells = useCallback(
    (update: (cells: NotebookCell[]) => NotebookCell[]) =>
      change((current) => {
        const cells = update(current.cells)
        return cells === current.cells ? current : { ...current, cells }
      }),
    [change]
  )

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!autosave.hasUnsavedChanges()) return
      void autosave.flush()
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      // Leaving for another page of the dashboard: save what is still waiting
      void autosave
        .flush()
        .then(() =>
          queryClient.invalidateQueries({ queryKey: notebookKeys.list(projectRef), exact: true })
        )
    }
  }, [autosave, projectRef, queryClient])

  // -------------------------------------------------------------------------
  // Running
  // -------------------------------------------------------------------------

  const [runs, setRuns] = useState<Record<string, CellRun>>({})
  const [allowChanges, setAllowChanges] = useState(false)
  const [isRunningAll, setIsRunningAll] = useState(false)
  const runners = useRef(new Map<string, AbortController>())
  const stopAll = useRef(false)

  useEffect(() => {
    const active = runners.current
    return () => active.forEach((controller) => controller.abort())
  }, [])

  const setRun = (cellId: string, run: CellRun | undefined) =>
    setRuns(({ [cellId]: _, ...others }) => (run ? { ...others, [cellId]: run } : others))

  /** Runs one query. Answers whether it worked. */
  const runCell = async (cellId: string, sql?: string): Promise<boolean> => {
    const cell = draftRef.current.cells.find((one) => one.id === cellId)
    if (cell?.type !== 'sql') return true
    const source = sql ?? cell.source
    if (!source.trim()) {
      setRun(cellId, undefined)
      return true
    }
    runners.current.get(cellId)?.abort()
    const controller = new AbortController()
    runners.current.set(cellId, controller)
    setRun(cellId, { state: 'running' })
    try {
      const result = await runNotebookCell(
        projectRef,
        { sql: source, allowChanges },
        controller.signal
      )
      if (controller.signal.aborted) return false
      setRun(cellId, { state: 'done', result, source })
      // The first time a cell is drawn, start from a chart that fits its result
      const now = draftRef.current.cells.find((one) => one.id === cellId)
      if (now?.type === 'sql' && now.view === 'chart' && !now.chart) {
        const chart = suggestChart(result.rows)
        if (chart) {
          setCells((cells) =>
            cells.map((one) => (one.id === cellId ? ({ ...one, chart } as NotebookCell) : one))
          )
        }
      }
      return true
    } catch (error) {
      if (controller.signal.aborted) {
        if (runners.current.get(cellId) === controller) setRun(cellId, undefined)
        return false
      }
      setRun(cellId, {
        state: 'error',
        message: error instanceof Error ? error.message : 'The query failed',
      })
      return false
    } finally {
      if (runners.current.get(cellId) === controller) runners.current.delete(cellId)
    }
  }

  /** Runs every query from top to bottom, one after the other. Stops at the first that fails. */
  const runAll = async () => {
    const ids = draftRef.current.cells
      .filter((cell) => cell.type === 'sql' && cell.source.trim())
      .map((cell) => cell.id)
    stopAll.current = false
    setIsRunningAll(true)
    setRuns(Object.fromEntries(ids.map((cellId) => [cellId, { state: 'waiting' }])))
    for (const cellId of ids) {
      if (stopAll.current || !(await runCell(cellId))) break
    }
    setRuns((current) =>
      Object.fromEntries(Object.entries(current).filter(([, run]) => run.state !== 'waiting'))
    )
    setIsRunningAll(false)
  }

  const stop = () => {
    stopAll.current = true
    runners.current.forEach((controller) => controller.abort())
  }

  // -------------------------------------------------------------------------
  // Somebody else saved first
  // -------------------------------------------------------------------------

  const keepMine = async () => {
    const theirs = await getNotebook(projectRef, id)
    await autosave.overwrite(theirs.version)
  }
  /** Drops this copy. The page opens the saved one again. */
  const takeTheirs = async () => {
    autosave.stop()
    await queryClient.resetQueries({ queryKey: notebookKeys.one(projectRef, id) })
  }

  return {
    ...draft,
    saveStatus,
    saveError,
    save: autosave.flush,
    discard: autosave.stop,
    setName: (name: string) => change((current) => ({ ...current, name })),
    setDescription: (description: string) => change((current) => ({ ...current, description })),
    setCells,
    runs,
    clearRun: (cellId: string) => {
      runners.current.get(cellId)?.abort()
      setRun(cellId, undefined)
    },
    runCell,
    runAll,
    stop,
    isRunningAll,
    allowChanges,
    setAllowChanges,
    keepMine,
    takeTheirs,
  }
}

export type NotebookEditorState = ReturnType<typeof useNotebookEditor>

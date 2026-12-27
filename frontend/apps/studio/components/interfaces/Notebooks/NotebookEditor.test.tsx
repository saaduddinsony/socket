import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { NotebookEditor } from './NotebookEditor'
import { getNotebook, runNotebookCell, saveNotebook } from '@/data/notebooks/notebooks-query'
import type { Notebook, NotebookCell } from '@/lib/notebooks/notebook'
import { customRender } from '@/tests/lib/custom-render'
import { ResponseError } from '@/types'

vi.mock('@/data/notebooks/notebooks-query', async (original) => ({
  ...(await original<object>()),
  runNotebookCell: vi.fn(),
  saveNotebook: vi.fn(),
  getNotebook: vi.fn(),
}))
vi.mock('@/components/ui/CodeEditor/CodeEditor', () => ({
  default: ({ value, onInputChange, options }: any) => (
    <textarea
      aria-label={options.ariaLabel}
      value={value}
      onChange={(event) => onInputChange(event.target.value)}
    />
  ),
}))
vi.mock('@/components/interfaces/SQLEditor/UtilityPanel/Results', () => ({
  default: ({ rows }: any) => <pre data-testid="rows">{JSON.stringify(rows)}</pre>,
}))

const run = vi.mocked(runNotebookCell)
const save = vi.mocked(saveNotebook)

const sql = (id: string, source: string, title = id): NotebookCell => ({
  id,
  type: 'sql',
  title,
  source,
  view: 'table',
})
const open = (cells: NotebookCell[]) => {
  const notebook: Notebook = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Weekly',
    description: '',
    version: 3,
    created_at: '2026-12-27T00:00:00Z',
    updated_at: '2026-12-27T00:00:00Z',
    cells,
  }
  return customRender(<NotebookEditor projectRef="default" notebook={notebook} />)
}
const cell = (name: string) => within(screen.getByRole('region', { name }))

describe('NotebookEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    run.mockResolvedValue({ rows: [{ n: 1 }], truncated: false, duration_ms: 5 })
    save.mockImplementation(
      async (_ref, _id, draft) => ({ ...draft, version: draft.version + 1 }) as any
    )
  })

  it('runs every query from top to bottom, only reading, and stops at the first that fails', async () => {
    run
      .mockResolvedValueOnce({ rows: [{ n: 1 }], truncated: false, duration_ms: 5 })
      .mockRejectedValueOnce(new ResponseError('cannot execute DELETE in a read-only transaction'))
    open([sql('one', 'select 1'), sql('two', 'delete from x'), sql('three', 'select 3')])
    await userEvent.click(screen.getByRole('button', { name: 'Run all' }))

    expect(await cell('two').findByText(/cannot execute DELETE/)).toBeVisible()
    expect(cell('two').getByText(/Turn on “Allow changes”/)).toBeVisible()
    expect(cell('one').getByTestId('rows')).toHaveTextContent('[{"n":1}]')
    expect(run.mock.calls.map(([, variables]) => variables)).toEqual([
      { sql: 'select 1', allowChanges: false },
      { sql: 'delete from x', allowChanges: false },
    ])
    await screen.findByRole('button', { name: 'Run all' })
    expect(cell('three').queryByText(/Waiting/)).toBeNull()
  })

  it('asks before a query that deletes, once changes are allowed', async () => {
    open([sql('one', 'delete from x')])
    await userEvent.click(screen.getByRole('switch'))
    await userEvent.click(screen.getByRole('button', { name: 'Run one' }))
    expect(run).not.toHaveBeenCalled()
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Run' })
    )
    await waitFor(() =>
      expect(run.mock.calls[0][1]).toEqual({ sql: 'delete from x', allowChanges: true })
    )
  })

  it('saves what is typed over the version it opened', async () => {
    open([sql('one', 'select 1')])
    fireEvent.change(screen.getByLabelText('SQL of one'), { target: { value: 'select 2' } })
    fireEvent.change(screen.getByLabelText('Name of the notebook'), { target: { value: 'Daily' } })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 3000 })
    expect(save.mock.calls[0][2]).toMatchObject({
      name: 'Daily',
      version: 3,
      cells: [{ id: 'one', source: 'select 2' }],
    })
    expect(await screen.findByText('Saved')).toBeVisible()
  })

  it('says when somebody else saved first, and keeps the copy that is picked', async () => {
    save.mockRejectedValueOnce(new ResponseError('changed', 409))
    vi.mocked(getNotebook).mockResolvedValue({ version: 9 } as Notebook)
    open([sql('one', 'select 1')])
    fireEvent.change(screen.getByLabelText('SQL of one'), { target: { value: 'select 2' } })
    expect(
      await screen.findByText('This notebook was changed somewhere else', {}, { timeout: 3000 })
    ).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Keep this copy' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][2]).toMatchObject({ version: 9, cells: [{ source: 'select 2' }] })
  })

  it('adds, moves and deletes cells', async () => {
    open([sql('one', 'select 1'), sql('two', 'select 2')])
    await userEvent.click(screen.getByRole('button', { name: 'More for two' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }))
    const names = () => screen.getAllByRole('region').map((one) => one.getAttribute('aria-label'))
    expect(names()).toEqual(['two', 'one'])

    await userEvent.click(screen.getAllByRole('button', { name: 'Note' })[0])
    expect(names()).toEqual(['two', 'Note', 'one'])
    await userEvent.type(screen.getByLabelText('Text of this note, in Markdown'), '**Why**')
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByText('Why').tagName).toBe('STRONG')

    await userEvent.click(screen.getByRole('button', { name: 'More for one' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(names()).toEqual(['two', 'Note'])
  })

  it('starts a chart that fits the result', async () => {
    run.mockResolvedValue({
      rows: [
        { day: '2026-12-01', count: '4' },
        { day: '2026-12-02', count: '6' },
      ],
      truncated: false,
      duration_ms: 5,
    })
    open([sql('one', 'select day, count from x')])
    await userEvent.click(screen.getByRole('button', { name: 'Chart' }))
    expect(cell('one').getByText('Run the query to draw the chart')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Run one' }))
    expect(await cell('one').findByRole('img', { name: 'Chart: one' })).toBeVisible()
    expect(cell('one').getByRole('button', { name: 'count' })).toBeVisible()
    await act(async () => {})
  })
})

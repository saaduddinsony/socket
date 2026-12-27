import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { RowReading } from '../RowReading'
import { projectCopilotApi, type ProjectCopilotColumns } from '@/lib/ai-api'

vi.mock('@/data/auth/session-access-token-query', () => ({
  useSessionAccessTokenQuery: () => ({ data: 'token' }),
}))
vi.mock('@/lib/ai-api', async (original) => ({
  ...(await original<typeof import('@/lib/ai-api')>()),
  hasAiAuth: () => true,
  projectCopilotApi: { getColumns: vi.fn(), setColumn: vi.fn() },
}))

const api = vi.mocked(projectCopilotApi)
const list = (notes: 'list' | null, missing: ProjectCopilotColumns['missing'] = []) =>
  ({
    tables: [
      { schema: 'auth', name: 'users', columns: [{ name: 'encrypted_password', kept: 'name' }] },
      {
        schema: 'public',
        name: 'people',
        columns: [
          { name: 'id', kept: null },
          { name: 'api_token', kept: 'name' },
          { name: 'notes', kept: notes },
        ],
      },
    ],
    missing,
  }) as ProjectCopilotColumns

const onChange = vi.fn()
const show = (checked = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RowReading projectRef="shop" checked={checked} isSaving={false} onChange={onChange} />
    </QueryClientProvider>
  )

beforeEach(() => {
  vi.clearAllMocks()
  api.getColumns.mockResolvedValue(list(null))
})

it('says at the switch what still goes out, and shows what stays, before it can be switched on', async () => {
  let arrive = (_: ProjectCopilotColumns) => {}
  api.getColumns.mockReturnValue(new Promise((resolve) => (arrive = resolve)))
  show()
  const rows = screen.getByRole('switch', { name: 'Copilot may read rows' })
  expect(rows).toBeDisabled()
  expect(rows).toHaveAccessibleDescription(/plain name, such as notes, still goes to the provider/)

  arrive(list(null))
  expect(await screen.findByText('api_token')).toBeInTheDocument()
  expect(screen.getByText('public.people')).toBeInTheDocument()
  expect(rows).toBeEnabled()
  await userEvent.click(rows)
  expect(onChange).toHaveBeenCalledWith(true)
})

it('stays off when the list did not load, and can still be switched off', async () => {
  api.getColumns.mockRejectedValue(new Error('no answer'))
  const { unmount } = show()
  expect(await screen.findByText('no answer')).toBeInTheDocument()
  expect(screen.getByRole('switch')).toBeDisabled()
  unmount()
  show(true)
  expect(screen.getByRole('switch')).toBeEnabled()
})

it('shows columns of the services on request', async () => {
  show()
  const more = await screen.findByRole('button', { name: /Show 1 more/ })
  expect(screen.queryByText('encrypted_password')).not.toBeInTheDocument()
  await userEvent.click(more)
  expect(screen.getByText('encrypted_password')).toBeInTheDocument()
})

it('adds a column to the list and takes it off again', async () => {
  api.setColumn.mockResolvedValueOnce(list('list')).mockResolvedValueOnce(list(null))
  show()
  await userEvent.click(await screen.findByRole('button', { name: 'Add a column' }))
  // What is kept already is not offered
  expect(screen.queryByText('public.people.api_token')).not.toBeInTheDocument()
  await userEvent.type(screen.getByPlaceholderText('Search a table or column'), 'people no')
  await userEvent.click(screen.getByText('public.people.notes'))
  const column = { schema: 'public', table: 'people', column: 'notes' }
  expect(api.setColumn).toHaveBeenLastCalledWith('token', 'shop', column, true)

  // One with the name of a secret cannot be taken off
  const off = await screen.findAllByRole('button', { name: /^Let Copilot read/ })
  expect(off).toHaveLength(1)
  await userEvent.click(off[0])
  expect(api.setColumn).toHaveBeenLastCalledWith('token', 'shop', column, false)
  await waitFor(() => expect(screen.queryByText('notes', { selector: 'span' })).toBeNull())
})

it('says that nothing is read while a column of the list is not there', async () => {
  const gone = { schema: 'public', table: 'people', column: 'remarks' }
  api.getColumns.mockResolvedValue(list(null, [gone]))
  api.setColumn.mockResolvedValue(list(null))
  show(true)
  expect(await screen.findByText('Copilot reads no rows now')).toBeInTheDocument()
  await userEvent.click(
    screen.getByRole('button', { name: 'Let Copilot read public.people.remarks' })
  )
  expect(api.setColumn).toHaveBeenLastCalledWith('token', 'shop', gone, false)
})

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MySqlMigration } from './MySqlMigration'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const answer = (body: object, ok = true) =>
  Promise.resolve({ ok, json: () => Promise.resolve(body) } as Response)

const fill = async () => {
  await userEvent.type(screen.getByLabelText('Host'), 'db.example.com')
  await userEvent.type(screen.getByLabelText('Database'), 'shop')
  await userEvent.type(screen.getByLabelText('User'), 'reader')
}

describe('MySqlMigration', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('only migrates a source that was tested, and shows what will be left out', async () => {
    fetchMock.mockReturnValueOnce(
      answer({
        success: true,
        version: '8.4.0',
        database: 'shop',
        tableCount: 4,
        estimatedRows: 1200,
        notes: ['2 views are not copied.'],
      })
    )
    render(<MySqlMigration projectRef="default" />)

    const start = screen.getByRole('button', { name: 'Start migration' })
    expect(start).toBeDisabled()

    await fill()
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    expect(await screen.findByText(/Found 4 tables with about 1,200 rows/)).toBeInTheDocument()
    expect(screen.getByText('2 views are not copied.')).toBeInTheDocument()
    expect(start).toBeEnabled()
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      action: 'test-connection',
      sourceType: 'mysql',
      mysqlConfig: {
        host: 'db.example.com',
        port: '3306',
        user: 'reader',
        password: '',
        database: 'shop',
      },
      targetSchema: 'public',
    })

    // Another database has not been tested
    await userEvent.type(screen.getByLabelText('Database'), '2')
    expect(start).toBeDisabled()
  })

  it('shows why a migration failed', async () => {
    fetchMock
      .mockReturnValueOnce(answer({ success: true, version: '8', tableCount: 1, estimatedRows: 1 }))
      .mockReturnValueOnce(
        answer({ success: false, error: { message: 'relation "orders" already exists' } }, false)
      )
    render(<MySqlMigration projectRef="default" />)

    await fill()
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Start migration' }))

    expect(await screen.findByText(/relation "orders" already exists/)).toBeInTheDocument()
    expect(screen.getByText('Migration failed:')).toBeInTheDocument()
  })
})

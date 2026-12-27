import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { copyText } from './PipelineCard'
import {
  checkConfig,
  checkSettings,
  draftOf,
  isConnectionChanged,
  newDraft,
  placeOf,
  toggleTables,
} from './Pipelines.utils'
import { PipelinesList, startOverText } from './PipelinesList'
import type { Pipeline } from '@/lib/pipelines/pipelines'
import { render } from '@/tests/helpers'

const pipeline: Pipeline = {
  id: 'p1',
  name: 'Reports',
  kind: 'postgres',
  config: {
    host: 'db.example.com',
    port: 5432,
    database: 'd',
    user: 'u',
    schema: 's',
    ssl: 'require',
  },
  secrets: ['password'],
  tables: [{ schema: 'shop', name: 'orders', copied: true, copied_rows: 1 }],
  copy_existing: true,
  max_wal_mb: 256,
  state: 'running',
  message: null,
  changes_sent: 12,
  last_change_at: null,
  waiting_bytes: 1024,
  created_at: '2026-12-27T00:00:00Z',
}
const tables = [
  { schema: 'public', name: 'orders', rows_estimate: 10, problem: null },
  { schema: 'public', name: 'logs', rows_estimate: 0, problem: 'It has no primary key' },
]

let pipelines: Pipeline[] = []
const calls: { method: string; path: string; body: any }[] = []

beforeEach(() => {
  pipelines = []
  calls.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split('/pipelines')[1] ?? ''
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      }
      const answer = path === '/tables' ? tables : method === 'GET' ? pipelines : {}
      return new Response(JSON.stringify(answer), { status: 200 })
    })
  )
})

describe('the page', () => {
  it('makes a pipeline', async () => {
    const user = userEvent.setup()
    render(<PipelinesList projectRef="default" />)
    await user.click(await screen.findByRole('button', { name: 'New pipeline' }))
    await user.type(screen.getByLabelText('Name'), 'Copy')
    // In jsdom, user-event does not move radio buttons and does not submit forms
    fireEvent.click(screen.getByRole('radio', { name: /HTTP address/ }))
    await user.type(screen.getByLabelText('Address'), 'https://example.com/hook')

    fireEvent.click(screen.getByRole('button', { name: 'Start pipeline' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Pick at least one table')

    expect(await screen.findByRole('checkbox', { name: /logs/ })).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: 'All tables in this list' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start pipeline' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual({
      method: 'POST',
      path: '',
      body: {
        name: 'Copy',
        kind: 'http',
        config: { url: 'https://example.com/hook' },
        tables: [{ schema: 'public', name: 'orders' }],
        copy_existing: true,
        max_wal_mb: 1024,
      },
    })
  })

  it('shows what is wrong and what waits on the disk', async () => {
    pipelines = [{ ...pipeline, state: 'retrying', message: 'The connection broke off' }]
    render(<PipelinesList projectRef="default" />)
    expect(await screen.findByText('Trying again')).toBeInTheDocument()
    expect(screen.getByText('The connection broke off')).toBeInTheDocument()
    expect(screen.getByText(/1 KB of changes are waiting/)).toHaveTextContent('at most 256 MB')
  })

  it('asks before starting over, and names what happens', async () => {
    const user = userEvent.setup()
    pipelines = [{ ...pipeline, state: 'ended', message: 'Over the limit' }]
    render(<PipelinesList projectRef="default" />)
    await user.click(await screen.findByRole('button', { name: 'Start over' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('are emptied and all rows are copied again')
    expect(calls).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Start over' }))
    await waitFor(() => expect(calls[0]).toMatchObject({ method: 'POST', path: '/p1/start-over' }))
  })
})

describe('the form', () => {
  it('leaves an untouched password out, so that the server keeps it', () => {
    const draft = draftOf(pipeline)
    expect(isConnectionChanged(draft, pipeline)).toBe(false)
    const config = checkConfig(draft)
    expect(config).toMatchObject({ ok: true, value: { host: 'db.example.com', port: 5432 } })
    expect(config.ok && 'password' in config.value).toBe(false)
    const typed = { ...draft, fields: { ...draft.fields, password: 'new' } }
    expect(isConnectionChanged(typed, pipeline)).toBe(true)
  })

  it('says what is missing', () => {
    const draft = newDraft('postgres')
    expect(checkSettings(draft)).toEqual({ ok: false, message: 'Give the pipeline a name' })
    expect(checkConfig(draft)).toEqual({
      ok: false,
      message: 'Give the address of the destination',
    })
    const badPort = { ...draft, fields: { ...draft.fields, host: 'a', port: 'x' } }
    expect(checkConfig(badPort)).toEqual({
      ok: false,
      message: 'The port is a number from 1 to 65535',
    })
    expect(checkConfig(newDraft('http')).ok).toBe(false)
  })

  it('adds and takes out tables without touching the others', () => {
    const [a, b] = [
      { schema: 'public', name: 'a' },
      { schema: 'public', name: 'b' },
    ]
    expect(toggleTables([a], [b], true)).toEqual([a, b])
    expect(toggleTables([a, b], [a], false)).toEqual([b])
  })
})

describe('words', () => {
  it('names the place without anything secret', () => {
    expect(placeOf(pipeline)).toBe('db.example.com:5432/d')
    expect(placeOf({ kind: 'http', config: { url: 'https://a.example/hook?key=1' } })).toBe(
      'a.example/hook'
    )
  })

  it('tells how far a table is', () => {
    const table = { schema: 'public', name: 'a', copied: false, copied_rows: null }
    expect(copyText(pipeline, table)).toBe('Waiting to be copied')
    expect(copyText(pipeline, { ...table, copied_rows: 1200 })).toBe('1,200 rows copied so far')
    expect(copyText({ copy_existing: false }, table)).toBe('Only changes since the start')
    expect(startOverText({ kind: 'http', copy_existing: true })).toContain('sent to your address')
  })
})

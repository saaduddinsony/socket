import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'

import { PostgresVersion } from './PostgresVersion'
import { aboutHowLong, checkFacts, lostByGoingBack, viewOf } from './PostgresVersion.utils'
import type {
  PostgresCheck,
  PostgresMove,
  PostgresVersionStatus,
} from '@/lib/api/self-hosted/postgres-version'
import { customRender } from '@/tests/lib/custom-render'
import { addAPIMock } from '@/tests/lib/msw'

const GB = 1024 ** 3

const status = (change: Partial<PostgresVersionStatus> = {}): PostgresVersionStatus => ({
  major: 15,
  newest: 17,
  shared: false,
  isDefault: false,
  unavailable: null,
  busy: false,
  job: null,
  check: null,
  move: null,
  ...change,
})
const good: PostgresCheck = {
  at: '2026-12-27T06:00:00.000Z',
  ok: true,
  problems: [],
  notes: ['Scheduled jobs go on after the move.'],
  major: 15,
  target: 17,
  databaseBytes: 2 * GB,
  neededBytes: 5 * GB,
  freeBytes: 40 * GB,
  imageHere: false,
  stopSeconds: 162,
}
const moved: PostgresMove = {
  state: 'moved',
  from: 15,
  to: 17,
  movedAt: '2026-12-27T06:10:00.000Z',
  report: { tables: 137, rows: 59389 },
  notes: [],
  canUndo: true,
  canRemoveCopy: true,
  projectsSince: [],
}

let now: PostgresVersionStatus
let sent: unknown[]
let answer: () => Response

beforeEach(() => {
  now = status()
  sent = []
  answer = () => HttpResponse.json({})
  addAPIMock({
    method: 'get',
    path: '/platform/projects/:ref/postgres' as any,
    response: () => HttpResponse.json(now) as any,
  })
  addAPIMock({
    method: 'post',
    path: '/platform/projects/:ref/postgres' as any,
    response: async ({ request }: { request: Request }) => {
      sent.push(await request.json())
      return answer() as any
    },
  })
})

const open = () => customRender(<PostgresVersion projectRef="abcdefgh" projectName="My shop" />)

describe('the Postgres version page', () => {
  it('lets a project move only after a check, and only once its name was typed', async () => {
    const user = userEvent.setup()
    answer = () => {
      now = status({ check: good })
      return HttpResponse.json(good)
    }
    open()
    const check = await screen.findByRole('button', { name: 'Check this project' })
    expect(screen.queryByRole('button', { name: 'Move to Postgres 17' })).toBeNull()
    await user.click(check)

    await user.click(await screen.findByRole('button', { name: 'Move to Postgres 17' }))
    expect(sent).toEqual([{ action: 'check' }])
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('about 3 minutes')
    expect(dialog).toHaveTextContent('5.0 GB needed, 40.0 GB free')
    expect(dialog).toHaveTextContent('The old database is kept afterwards until you remove it')
    const confirm = () =>
      screen.getAllByRole('button', { name: 'Move to Postgres 17' }).at(-1) as HTMLButtonElement
    expect(confirm()).toBeDisabled()
    await user.type(screen.getByLabelText(/to confirm/), 'My shop')
    expect(confirm()).toBeEnabled()
    await user.click(confirm())
    await waitFor(() => expect(sent.at(-1)).toEqual({ action: 'move', confirm: 'abcdefgh' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('says why a project cannot move, and offers no move', async () => {
    now = status({
      check: { ...good, ok: false, problems: ['Postgres 17 does not have this extension: plv8.'] },
    })
    open()
    expect(await screen.findByText(/does not have this extension: plv8/)).toBeInTheDocument()
    expect(screen.getByText(/Nothing was changed/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Move to Postgres 17' })).toBeNull()
  })

  it('shows the steps while it moves, and nothing to press', async () => {
    now = status({
      busy: true,
      job: {
        id: 'a',
        type: 'postgres-move',
        state: 'running',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        steps: [{ key: 'copy', label: 'Copy the data', state: 'running', done: 40, total: 80 }],
      } as any,
    })
    open()
    expect(await screen.findByText('Moving to another Postgres version')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says before going back what the old database does not have', async () => {
    const user = userEvent.setup()
    now = status({
      major: 17,
      isDefault: true,
      move: { ...moved, projectsSince: ['Bakery', 'Garden'] },
    })
    open()
    expect(await screen.findByText(/compared 137 tables with 59,389 rows/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Go back to Postgres 15' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Everything written since the move')
    expect(dialog).toHaveTextContent('These projects were made since')
    expect(dialog).toHaveTextContent('Bakery, Garden')
    expect(dialog).toHaveTextContent('A backup of the data as it is now is made first')
    expect(sent).toEqual([])
  })

  it('removes the copy that is not in use after its name was typed', async () => {
    const user = userEvent.setup()
    now = status({
      check: good,
      move: { ...moved, state: 'undone', undoneAt: '2026-12-27T07:00:00Z', canUndo: false },
    })
    open()
    // Until it is gone there is no second move
    await user.click(await screen.findByRole('button', { name: 'Remove the Postgres 17 copy' }))
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    await user.type(await screen.findByLabelText(/to confirm/), 'My shop')
    await user.click(screen.getByRole('button', { name: 'Remove it' }))
    await waitFor(() => expect(sent).toEqual([{ action: 'remove-copy', confirm: 'abcdefgh' }]))
  })

  it('has nothing to press on the newest version, a shared database or a paused project', async () => {
    now = status({ major: 17 })
    const newest = open()
    expect(await screen.findByText('This is the newest version')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    newest.unmount()

    now = status({ shared: true })
    const shared = open()
    expect(await screen.findByText(/uses the default project's database/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    shared.unmount()

    now = status({ unavailable: 'This project is paused. Resume it to move its database.' })
    open()
    expect(await screen.findByText(/This project is paused/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check this project' })).toBeDisabled()
  })
})

describe('what the page says', () => {
  it('chooses what to show from where the project is', () => {
    expect(viewOf(status())).toBe('can-move')
    expect(viewOf(status({ major: null }))).toBe('unknown')
    expect(viewOf(status({ shared: true, major: 15 }))).toBe('shared')
    expect(viewOf(status({ major: 17 }))).toBe('newest')
    expect(viewOf(status({ major: 17, move: moved }))).toBe('moved')
    expect(viewOf(status({ major: 17, move: { ...moved, canUndo: false } }))).toBe('newest')
    expect(viewOf(status({ move: { ...moved, state: 'undone' } }))).toBe('went-back')
    expect(viewOf(status({ move: { ...moved, state: 'failed', canUndo: false } }))).toBe('can-move')
  })

  it('rounds times up, never down', () => {
    expect(aboutHowLong(60)).toBe('about a minute')
    expect(aboutHowLong(121)).toBe('about 3 minutes')
    expect(aboutHowLong(3 * 3600)).toBe('about 3 hours')
  })

  it('names one project or several, and the download only when it is needed', () => {
    expect(lostByGoingBack({ ...moved, projectsSince: ['Bakery'] }, true, 'x')[1]).toContain(
      'This project was made since and will be missing from it, although it keeps running: Bakery.'
    )
    expect(lostByGoingBack(moved, false, 'x')).toHaveLength(1)
    expect(checkFacts({ ...good, imageHere: true }).join()).not.toContain('downloaded')
  })
})

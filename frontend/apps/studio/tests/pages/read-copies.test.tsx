import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { CopyList, ReadCopy } from '@/lib/api/self-hosted/copies'

const { create, remake, remove, answer } = vi.hoisted(() => ({
  create: vi.fn(),
  remake: vi.fn(),
  remove: vi.fn(),
  answer: { current: {} as Record<string, unknown> },
}))

vi.mock('common', () => ({ useParams: () => ({ ref: 'shop' }) }))
vi.mock('@/hooks/misc/useSelectedOrganization', () => ({
  useSelectedOrganizationQuery: () => ({ data: { slug: 'acme' } }),
}))
vi.mock('@/data/database/read-copies-query', () => ({
  useReadCopiesQuery: () => answer.current,
  useCreateCopyMutation: () => ({ mutate: create, isPending: false }),
  useRemakeCopyMutation: () => ({ mutate: remake, isPending: false }),
  useRemoveCopyMutation: () => ({ mutate: remove, isPending: false }),
}))
vi.mock('@/components/layouts/DefaultLayout', () => ({ default: () => null }))
vi.mock('@/components/layouts/DatabaseLayout/DatabaseLayout', () => ({ default: () => null }))

import ReadCopiesPage from '@/pages/project/[ref]/database/copies'

const copy = (changes: Partial<ReadCopy> = {}): ReadCopy => ({
  id: 'copyaaaaaaaaaaaaaaaa',
  state: 'following',
  server: { id: 'srv_1', name: 'Frankfurt 1', location: 'Frankfurt, Germany', state: 'connected' },
  createdAt: '2026-01-01T00:00:00Z',
  copiedAt: '2026-01-01T00:01:00Z',
  delay: { upToDate: false, atMostMs: 2100, bytes: 400, at: '2026-01-02T00:00:00Z' },
  copying: null,
  heldBytes: 0,
  problem: null,
  apiUrl: 'https://socket.example/projects/copyaaaaaaaaaaaaaaaa/rest/v1',
  database: { host: 'socket-copyaaaaaaaaaaaaaaaa-db', port: 5432, name: 'postgres' },
  ...changes,
})

const show = (changes: Partial<CopyList>) => {
  const data: CopyList = {
    available: true,
    unavailableReason: null,
    limitBytes: 1024 ** 3,
    maxCopies: 2,
    servers: [
      { id: 'main', name: 'Main server', location: '', delayMs: null, reason: null },
      { id: 'srv_1', name: 'Frankfurt 1', location: 'Frankfurt', delayMs: 12, reason: 'Out of contact' },
    ],
    databaseBytes: 1000,
    copies: [],
    ...changes,
  }
  answer.current = { data, error: null, isPending: false }
  render(<ReadCopiesPage dehydratedState={undefined} />)
}

describe('the read copies page', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows the address of a copy and the most it can be behind', () => {
    show({ copies: [copy()] })
    expect(screen.getByText('At most 3 seconds behind')).toBeTruthy()
    expect(screen.getByText('https://socket.example/projects/copyaaaaaaaaaaaaaaaa/rest/v1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copy again' })).toBeNull()
  })

  it('says that a copy was given up and why, and copies it again when asked', () => {
    show({ copies: [copy({ state: 'lost', delay: null, problem: 'It was behind by more than 1024 MB.' })] })
    expect(screen.getByText('Fell too far behind')).toBeTruthy()
    expect(screen.getByText(/behind by more than 1024 MB/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy again' }))
    expect(remake.mock.calls[0][0]).toEqual({ id: 'copyaaaaaaaaaaaaaaaa' })
  })

  it('makes a copy only after a server was chosen, and offers no server that cannot take one', () => {
    show({})
    expect(screen.getByText(/has no read copies yet/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add read copy' }))
    expect(create).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: /Frankfurt 1/ })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Start copying' }))
    expect(create.mock.calls[0][0]).toEqual({ server: 'main' })
  })

  it('asks before a copy is removed', () => {
    show({ copies: [copy()] })
    fireEvent.click(screen.getByRole('button', { name: 'Remove the read copy on Frankfurt 1' }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove read copy' }))
    expect(remove.mock.calls[0][0]).toEqual({ id: 'copyaaaaaaaaaaaaaaaa' })
  })

  it('offers nothing where a project cannot have copies, and says why', () => {
    show({ available: false, unavailableReason: 'The database image is too old.' })
    expect(screen.getByText('The database image is too old.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add read copy' })).toBeNull()
  })
})

import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { General } from './General'
import { render } from '@/tests/helpers'

let project: Record<string, unknown> | undefined
const updateProject = vi.fn()
const replace = vi.fn()

vi.mock('@/lib/constants', async (original) => ({
  ...(await original<typeof import('@/lib/constants')>()),
  IS_PLATFORM: false,
}))
vi.mock('next/router', () => ({ useRouter: () => ({ replace }) }))
vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: project }),
}))
vi.mock('@/hooks/misc/useCheckPermissions', () => ({
  useAsyncCheckPermissions: () => ({ can: true }),
}))
vi.mock('@/data/projects/project-update-mutation', () => ({
  useProjectUpdateMutation: () => ({ mutate: updateProject, isPending: false }),
}))

const field = (name: string) => document.querySelector(`input[name="${name}"]`) as HTMLInputElement
const nameField = () => field('name')
const idField = () => field('ref')
// While it follows the name, the ID is text with Copy and Edit beside it, not a field
const idValue = () =>
  (document.querySelector('[data-value]') as HTMLElement | null)?.dataset.value ?? idField()?.value
const typeId = (value: string) => {
  if (!idField()) fireEvent.click(screen.getByRole('button', { name: /^Edit project ID$/i }))
  fireEvent.change(idField(), { target: { value } })
}
const save = () => screen.getByRole('button', { name: /Save changes/i })

describe('General settings on a self-hosted server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    project = { id: 1, ref: 'default', internal_ref: 'default', name: 'Default Project' }
  })

  it('lets the ID follow the name while it is typed, and says what saving changes', async () => {
    render(<General />)
    expect(idValue()).toBe('default')
    expect(idField()).toBeNull()
    expect(screen.getByRole('button', { name: /^Copy project ID$/i })).toBeInTheDocument()
    expect(save()).toBeDisabled()

    fireEvent.change(nameField(), { target: { value: 'Acme Shop' } })
    await waitFor(() => expect(idValue()).toBe('acme-shop'))
    expect(screen.getByText(/Saving changes the project ID from/i)).toBeInTheDocument()
    expect(screen.getByText(/keeps\s+working/i)).toBeInTheDocument()
    expect(screen.getByText(/No data moves/i)).toBeInTheDocument()

    fireEvent.click(save())
    await waitFor(() => expect(updateProject).toHaveBeenCalled())
    expect(updateProject.mock.calls[0][0]).toEqual({
      ref: 'default',
      name: 'Acme Shop',
      newRef: 'acme-shop',
    })
  })

  it('saves an ID typed by hand, which then stops following the name', async () => {
    render(<General />)
    typeId('My Farm')
    await waitFor(() => expect(idValue()).toBe('my-farm'))
    expect(save()).toBeEnabled()

    fireEvent.change(nameField(), { target: { value: 'Something else' } })
    expect(idValue()).toBe('my-farm')

    // And follows it again when asked to
    fireEvent.click(screen.getByRole('button', { name: /follow the name again/i }))
    await waitFor(() => expect(idValue()).toBe('something-else'))
    expect(idField()).toBeNull()
    typeId('my-farm')

    fireEvent.click(save())
    await waitFor(() => expect(updateProject).toHaveBeenCalled())
    expect(updateProject.mock.calls[0][0]).toMatchObject({ ref: 'default', newRef: 'my-farm' })
  })

  it('keeps the ID when asked to, and then changes only the name', async () => {
    render(<General />)
    fireEvent.change(nameField(), { target: { value: 'Acme Shop' } })
    await waitFor(() => expect(idValue()).toBe('acme-shop'))
    fireEvent.click(screen.getByRole('button', { name: /^Keep default$/i }))
    await waitFor(() => expect(idValue()).toBe('default'))
    expect(screen.queryByText(/Saving changes the project ID from/i)).not.toBeInTheDocument()

    fireEvent.click(save())
    await waitFor(() => expect(updateProject).toHaveBeenCalled())
    expect(updateProject.mock.calls[0][0]).toEqual({
      ref: 'default',
      name: 'Acme Shop',
      newRef: undefined,
    })
  })

  it('refuses an ID that cannot be one, without asking the server', async () => {
    render(<General />)
    typeId('new')
    expect(await screen.findByRole('alert')).toHaveTextContent(/Socket uses itself/i)
    expect(save()).toBeDisabled()
    expect(screen.queryByText(/Saving changes the project ID from/i)).not.toBeInTheDocument()
  })

  it('names the new API address of a project whose address carries its ID', async () => {
    project = {
      id: 2,
      ref: 'store',
      internal_ref: 'abcdefghij',
      previous_refs: ['shop-one'],
      name: 'Shop One',
      restUrl: 'https://api.example.com/projects/store/rest/v1/',
    }
    render(<General />)
    expect(screen.getByText(/Earlier IDs of this project that still work/i)).toHaveTextContent(
      'shop-one'
    )
    expect(screen.getByText(/stay named abcdefghij/i)).toBeInTheDocument()
    typeId('shop')
    expect(await screen.findByText('https://api.example.com/projects/shop')).toBeInTheDocument()
  })
})

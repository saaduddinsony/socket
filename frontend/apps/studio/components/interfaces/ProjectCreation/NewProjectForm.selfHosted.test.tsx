import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { render } from '@/tests/helpers'

vi.mock('@/hooks/misc/useIsFeatureEnabled', () => ({
  useIsFeatureEnabled: vi.fn(() => false),
}))

import { NewProjectForm } from './NewProjectForm'

describe('NewProjectForm on a self-hosted server', () => {
  it('says what a new project gets and asks only for a name', () => {
    const onCreate = vi.fn()
    render(
      <NewProjectForm
        isAdmin
        isOrganizationsSuccess
        isSubmitting={false}
        onCreate={onCreate}
        onCancel={() => {}}
      />
    )

    expect(screen.getByText(/Every project runs on its own, on this server/i)).toBeInTheDocument()
    expect(screen.getByText(/scheduled backups of its own/i)).toBeInTheDocument()
    expect(screen.getByText(/cover the default project only, for now/i)).toBeInTheDocument()
    expect(screen.queryByText(/Bring your own LLM keys/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/AI service pods/i)).not.toBeInTheDocument()

    // The project is backed up, so nothing has to be confirmed before it is created
    const create = screen.getByRole('button', { name: /Create new project/i })
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/Project name/i), { target: { value: 'Shop' } })
    expect(create).toBeEnabled()
    fireEvent.click(create)
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Shop' }))
  })
})

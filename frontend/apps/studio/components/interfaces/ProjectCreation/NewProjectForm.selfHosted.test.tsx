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
    expect(screen.getByText(/cover the default project\s+only, for now/i)).toBeInTheDocument()
    expect(screen.queryByText(/Bring your own LLM keys/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/AI service pods/i)).not.toBeInTheDocument()

    // Nothing is created until the person has confirmed that there are no backups yet
    const create = screen.getByRole('button', { name: /Create new project/i })
    fireEvent.change(screen.getByLabelText(/Project name/i), { target: { value: 'Shop' } })
    expect(create).toBeDisabled()
    fireEvent.click(create)
    expect(onCreate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText(/Socket does not back up this project yet/i))
    expect(create).toBeEnabled()
    fireEvent.click(create)
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Shop' }))
  })
})

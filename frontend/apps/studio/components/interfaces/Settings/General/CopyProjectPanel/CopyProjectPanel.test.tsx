import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CopyProjectPanel } from './CopyProjectPanel'
import { copyStepStates } from './CopyProjectPanel.utils'
import { render } from '@/tests/helpers'

const start = vi.fn()
let status: Record<string, unknown> | undefined
const project = { ref: 'shop', name: 'Shop', organization_id: 7 }

vi.mock('common', async (original) => ({
  ...(await original<typeof import('common')>()),
  useParams: () => ({ ref: 'shop' }),
}))
vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: project }),
}))
vi.mock('@/data/organizations/organizations-query', () => ({
  useOrganizationsQuery: () => ({ data: [{ id: 7, slug: 'acme', name: 'Acme' }] }),
}))
vi.mock('@/data/projects/project-copy-query', () => ({
  useProjectCopyQuery: () => ({ data: status, error: null }),
  useProjectCopyMutation: () => ({ mutate: start, reset: vi.fn(), isPending: false, error: null }),
}))

const copy = {
  id: '1',
  targetId: 'shop-copy',
  name: 'Shop copy',
  state: 'running',
  step: 'data',
  percent: 40,
  notes: [],
  error: null,
  finishedAt: null,
}

describe('CopyProjectPanel', () => {
  beforeEach(() => start.mockClear())

  it('starts a copy with the name that was typed', async () => {
    status = { problem: null, copy: null }
    render(<CopyProjectPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy project' }))
    const name = await screen.findByLabelText('Name of the new project')
    expect(name).toHaveValue('Shop copy')
    fireEvent.change(name, { target: { value: ' Trial ' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy project' }).at(-1)!)
    expect(start.mock.calls[0][0]).toEqual({ name: 'Trial', organizationSlug: 'acme' })
  })

  it('says why a project cannot be copied', () => {
    status = { problem: 'This project is paused. Resume it, then copy it.', copy: null }
    render(<CopyProjectPanel />)
    expect(screen.getByText(/This project is paused/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy project' })).toBeDisabled()
  })

  it('shows how far a copy is, and then leads to it', () => {
    status = { problem: 'A backup of this project is running', copy }
    const { rerender } = render(<CopyProjectPanel />)
    expect(screen.getByText('Fill the new project')).toBeInTheDocument()
    expect(screen.getByText('40%')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy project' })).toBeDisabled()

    const finishedAt = new Date().toISOString()
    status = { problem: null, copy: { ...copy, state: 'done', notes: ['One thing.'], finishedAt } }
    rerender(<CopyProjectPanel />)
    expect(screen.getByRole('link', { name: 'Open the copy' })).toHaveAttribute(
      'href',
      '/project/shop-copy'
    )
    expect(screen.getByText('One thing.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Shop copy is ready.')).not.toBeInTheDocument()
  })

  it('knows which steps are over', () => {
    expect(copyStepStates({ step: 'data', percent: 40 }).map((step) => step.state)).toEqual([
      'done',
      'done',
      'running',
      'waiting',
    ])
  })
})

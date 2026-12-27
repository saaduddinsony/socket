import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { DeleteProjectPanel } from './DeleteProjectPanel'
import { render } from '@/tests/helpers'

let project: Record<string, unknown> | undefined

vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: project }),
}))
vi.mock('@/hooks/misc/useSelectedOrganization', () => ({
  useSelectedOrganizationQuery: () => ({ data: { slug: 'org' } }),
}))
vi.mock('./DeleteProjectButton', () => ({
  DeleteProjectButton: () => <button>Delete project</button>,
}))

describe('DeleteProjectPanel', () => {
  it('tells the owner of a project with its own stack that its backups go with it', () => {
    project = { ref: 'abcdefghij', stack_kind: 'stack' }
    render(<DeleteProjectPanel />)

    expect(screen.getByText(/Download a backup from Database, Backups first/i)).toBeInTheDocument()
    expect(screen.getByText(/its backups stay on the server for 7 days/i)).toBeInTheDocument()
    expect(screen.queryByText(/Make sure you have made a backup/i)).not.toBeInTheDocument()
  })

  it('keeps the usual warning for every other project', () => {
    project = { ref: 'legacyproject' }
    render(<DeleteProjectPanel />)

    expect(screen.getByText(/Make sure you have made a backup/i)).toBeInTheDocument()
    expect(screen.queryByText(/its backups stay on the server/i)).not.toBeInTheDocument()
  })

  it('does not offer to delete the default project, which the server refuses', () => {
    project = { ref: 'default' }
    render(<DeleteProjectPanel />)

    expect(screen.getByText(/The default project cannot be deleted/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete project/i })).not.toBeInTheDocument()
  })

  it('knows the default project under any ID it was given', () => {
    project = { ref: 'main-app', internal_ref: 'default' }
    render(<DeleteProjectPanel />)

    expect(screen.getByText(/The default project cannot be deleted/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete project/i })).not.toBeInTheDocument()
  })
})

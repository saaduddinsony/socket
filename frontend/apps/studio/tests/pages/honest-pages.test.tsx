import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pages that used to report a success without doing the work. Each one must now either
// leave the control out or say plainly what is missing.

const { replace, branchQuery } = vi.hoisted(() => ({
  replace: vi.fn(),
  branchQuery: { current: {} as Record<string, unknown> },
}))

vi.mock('@/lib/constants', () => ({ IS_PLATFORM: false, DOCS_URL: 'https://docs.example' }))
vi.mock('next/router', () => ({
  useRouter: () => ({ replace, push: vi.fn(), query: { ref: 'default-feature-x' } }),
}))
vi.mock('common', () => ({ useParams: () => ({ ref: 'default-feature-x', slug: 'org' }) }))
vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: { parent_project_ref: 'default' } }),
}))
vi.mock('@/data/branches/branches-query', () => ({
  useBranchesQuery: () => branchQuery.current,
}))
vi.mock('@/data/branches/branch-diff-query', () => ({
  useBranchDiffQuery: () => ({ data: '', isPending: false }),
}))
vi.mock('@/components/interfaces/BranchManagement/DatabaseDiffPanel', () => ({
  DatabaseDiffPanel: () => <div data-testid="diff" />,
}))
vi.mock('@/components/interfaces/BranchManagement/SocketMerge', () => ({
  SocketMerge: () => <div data-testid="socket-merge" />,
}))
vi.mock('@/components/layouts/DefaultLayout', () => ({ DefaultLayout: ({ children }: any) => children }))
vi.mock('@/components/layouts/ProjectLayout', () => ({ ProjectLayout: ({ children }: any) => children }))

vi.mock('@/components/interfaces/Organization/TeamSettings/InviteMemberButton', () => ({
  InviteMemberButton: () => <button>Invite members</button>,
}))
vi.mock('@/components/interfaces/Organization/TeamSettings/MembersView', () => ({
  default: () => <div data-testid="members" />,
}))
vi.mock('@/components/ui/DocsButton', () => ({ DocsButton: () => null }))
vi.mock('@/data/organization-members/organization-roles-query', () => ({
  useOrganizationRolesV2Query: () => ({ data: undefined }),
}))
vi.mock('@/data/projects/org-projects-infinite-query', () => ({
  useOrgProjectsInfiniteQuery: () => ({ data: undefined }),
}))

import { TeamSettings } from '@/components/interfaces/Organization/TeamSettings/TeamSettings'
import { InfrastructureDiagramCanvas } from '@/components/interfaces/ProjectHome/InfrastructureDiagramCanvas'
import MergeBranchPage from '@/pages/project/[ref]/merge'

describe('branch merge page', () => {
  beforeEach(() => {
    replace.mockClear()
    branchQuery.current = {
      data: [
        { name: 'main', project_ref: 'default', is_default: true },
        { name: 'feature-x', project_ref: 'default-feature-x', is_default: false },
      ],
      isSuccess: true,
    }
  })

  it('offers no merge button for a branch of the older kind and says why', () => {
    render(<MergeBranchPage dehydratedState={undefined} />)

    expect(screen.queryByRole('button', { name: /merge into production/i })).toBeNull()
    expect(screen.getByText('This branch is of the older kind and cannot be merged')).toBeTruthy()
    expect(screen.queryByTestId('socket-merge')).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it('opens the real merge review for a branch with a database of its own', () => {
    branchQuery.current = {
      data: [
        { name: 'main', project_ref: 'default', is_default: true },
        { name: 'feature-x', project_ref: 'default-feature-x', is_default: false, kind: 'stack' },
      ],
      isSuccess: true,
    }
    render(<MergeBranchPage dehydratedState={undefined} />)

    expect(screen.getByTestId('socket-merge')).toBeTruthy()
    expect(replace).not.toHaveBeenCalled()
  })

  it('goes back to the list of branches when the address is not a branch', () => {
    branchQuery.current = {
      data: [{ name: 'main', project_ref: 'default', is_default: true }],
      isSuccess: true,
    }
    render(<MergeBranchPage dehydratedState={undefined} />)

    expect(replace).toHaveBeenCalledWith('/project/default/branches')
  })
})

describe('team settings on a self-hosted server', () => {
  it('explains the shared login instead of offering invitations', () => {
    render(<TeamSettings />)

    expect(screen.queryByRole('button', { name: 'Invite members' })).toBeNull()
    expect(screen.getByText('This dashboard has one shared login')).toBeTruthy()
  })
})

describe('infrastructure drawing', () => {
  it('has no Add Location and ignores replica boxes an older version kept in the browser', () => {
    localStorage.setItem(
      'socket-topology-replicas-default',
      JSON.stringify([
        {
          id: 'rep-1',
          name: 'Read Replica (Central)',
          regionName: 'Central Europe (Frankfurt)',
          regionCode: 'eu-central-1',
          flag: '',
          compute: '4 Cores',
          latency: '~72ms',
          status: 'healthy',
        },
      ])
    )

    render(<InfrastructureDiagramCanvas projectRef="default" />)

    expect(screen.queryByText('Add Location')).toBeNull()
    expect(screen.queryByText(/Read Replica/)).toBeNull()
    // Nothing has been moved and no replica is drawn, so there is nothing to reset
    expect(screen.queryByText(/Reset view/i)).toBeNull()
  })

  it('draws the read copies it is given, with what was measured', () => {
    render(
      <InfrastructureDiagramCanvas
        projectRef="abc"
        copies={[{ id: 'copya', server: 'Frankfurt 1', summary: 'Up to date', tone: 'good' }]}
      />
    )
    const link = screen.getByRole('link', { name: /Read copy on Frankfurt 1/ })
    expect(link.getAttribute('href')).toBe('/project/abc/database/copies')
    expect(link.textContent).toContain('Up to date')
  })
})

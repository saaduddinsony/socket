import { beforeEach, describe, expect, it, vi } from 'vitest'

import { previewProjectTransfer, ProjectTransferError, transferProject } from './project-transfer'

const executeQuery = vi.fn()
vi.mock('./query', () => ({ executeQuery: (options: unknown) => executeQuery(options) }))

const organizations = [
  { id: 1, slug: 'default-org-slug', name: 'Socket Organization' },
  { id: 2, slug: 'acme', name: 'Acme' },
]
const members: Record<string, { primary_email: string }[]> = {
  'default-org-slug': [{ primary_email: 'owner@example.com' }, { primary_email: 'dev@example.com' }],
  acme: [{ primary_email: 'owner@example.com' }],
}
let project: Record<string, unknown> | null

vi.mock('./metadata', () => ({
  getSocketProjectByRef: vi.fn(async () => project),
  getSocketOrganizationBySlug: vi.fn(
    async (slug: string) => organizations.find((item) => item.slug === slug) ?? null
  ),
  getSocketOrganizationMembers: vi.fn(async (slug: string) => members[slug] ?? []),
}))

beforeEach(() => {
  project = { ref: 'acmeshop', name: 'Shop', organization_id: 1, removed_at: null }
  executeQuery.mockReset()
  executeQuery.mockImplementation(async ({ query, parameters }: { query: string; parameters: unknown[] }) => {
    if (query.includes('FROM _socket_metadata.organizations')) {
      return { data: organizations.filter((item) => item.id === parameters[0]) }
    }
    return { data: [{ ref: parameters[1] }] }
  })
})

describe('previewProjectTransfer', () => {
  it('says who gains and who loses access, and that nothing else changes', async () => {
    const preview = await previewProjectTransfer('acmeshop', 'acme')
    expect(preview.valid).toBe(true)
    expect(preview.errors).toEqual([])
    expect(preview.warnings[0].message).toBe(
      '1 member of Socket Organization is not in Acme and will no longer see this project.'
    )
    expect(preview.info[0].message).toBe('1 member of Acme will see Shop.')
    expect(preview.info[1].message).toContain('API keys')
    expect(preview.target_organization).toEqual({ slug: 'acme', name: 'Acme' })
    // Looking changes nothing
    expect(executeQuery.mock.calls.every(([options]) => !/UPDATE/.test(options.query))).toBe(true)
  })

  it.each([
    ['default', 'acme', 'default_project'],
    ['acmeshop', 'default-org-slug', 'same_organization'],
    ['acmeshop', 'nowhere', 'target_not_found'],
    ['acmeshop', '', 'target_missing'],
  ])('refuses %s to %s', async (ref, target, key) => {
    const preview = await previewProjectTransfer(ref, target)
    expect(preview.valid).toBe(false)
    expect(preview.errors[0].key).toBe(key)
  })

  it('refuses a deleted project', async () => {
    project = { ...project, removed_at: '2026-12-26T00:00:00Z' }
    expect((await previewProjectTransfer('acmeshop', 'acme')).errors[0].key).toBe('project_not_found')
  })
})

describe('transferProject', () => {
  it('changes only the organization, and only from the one it was seen in', async () => {
    const moved = await transferProject('acmeshop', 'acme')
    expect(moved).toMatchObject({ ref: 'acmeshop', target_organization: { slug: 'acme' } })
    const update = executeQuery.mock.calls.find(([options]) => /UPDATE/.test(options.query))![0]
    expect(update.query).toMatch(/SET organization_id = \$1\s+WHERE ref = \$2 AND organization_id = \$3 AND removed_at IS NULL/)
    expect(update.parameters).toEqual([2, 'acmeshop', 1])
  })

  it('fails when someone else moved the project first', async () => {
    executeQuery.mockImplementation(async ({ query, parameters }: { query: string; parameters: unknown[] }) =>
      query.includes('FROM _socket_metadata.organizations')
        ? { data: organizations.filter((item) => item.id === parameters[0]) }
        : { data: [] }
    )
    await expect(transferProject('acmeshop', 'acme')).rejects.toMatchObject({
      key: 'changed_meanwhile',
      status: 409,
    })
  })

  it('never moves the default project', async () => {
    await expect(transferProject('default', 'acme')).rejects.toBeInstanceOf(ProjectTransferError)
    expect(executeQuery).not.toHaveBeenCalled()
  })
})

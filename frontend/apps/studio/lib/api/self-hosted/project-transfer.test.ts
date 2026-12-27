import { beforeEach, describe, expect, it, vi } from 'vitest'

import { previewProjectTransfer, transferSocketProject } from './project-transfer'

const executeQuery = vi.hoisted(() => vi.fn())
const metadata = vi.hoisted(() => ({
  ensureMetadataSchema: vi.fn(async () => {}),
  getSocketProjectByRef: vi.fn(),
  getSocketOrganizationBySlug: vi.fn(),
  getSocketOrganizations: vi.fn(),
  getSocketOrganizationInvitations: vi.fn(async (): Promise<unknown[]> => []),
}))
vi.mock('./query', () => ({ executeQuery }))
vi.mock('./metadata', () => metadata)
const emitPlatformEvent = vi.hoisted(() => vi.fn(async (_event: unknown) => {}))
vi.mock('./platform-webhooks/deliver', () => ({ emitPlatformEvent }))

const acme = { id: 1, name: 'Acme', slug: 'acme' }
const globex = { id: 2, name: 'Globex', slug: 'globex' }
const project = { ref: 'abcdefghij', slug: 'shop', name: 'Shop', organization_id: 1 }

describe('project transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    metadata.getSocketProjectByRef.mockImplementation(async (ref: string) =>
      ref === project.ref ? project : ref === 'default' ? { ...project, ref: 'default' } : null
    )
    metadata.getSocketOrganizations.mockResolvedValue([acme, globex])
    metadata.getSocketOrganizationBySlug.mockImplementation(
      async (slug: string) => [acme, globex].find((org) => org.slug === slug) ?? null
    )
    executeQuery.mockImplementation(async ({ query }: { query: string }) =>
      /UPDATE/.test(query)
        ? { data: [{ ref: project.ref }], error: undefined }
        : { data: [{ found: false }], error: undefined }
    )
  })

  it('says what stays the same before anything moves', async () => {
    const preview = await previewProjectTransfer(project.ref, 'globex')
    expect(preview.valid).toBe(true)
    expect(preview.errors).toEqual([])
    expect(preview.info[0].message).toContain('no downtime')
    expect(executeQuery.mock.calls.every(([call]) => !/UPDATE/.test(call.query))).toBe(true)
  })

  it('names open invitations that are about this project', async () => {
    metadata.getSocketOrganizationInvitations.mockResolvedValue([
      { role_scoped_projects: ['shop'] },
      { role_scoped_projects: ['another'] },
      { role_scoped_projects: null },
    ])
    const preview = await previewProjectTransfer(project.ref, 'globex')
    expect(preview.warnings).toHaveLength(1)
    expect(preview.warnings[0].message).toContain('One open invitation of Acme names')
  })

  it.each([
    ['default', 'globex', 'default_project'],
    [project.ref, 'acme', 'same_organization'],
    [project.ref, 'nobody', 'organization_not_found'],
    ['missing', 'globex', 'project_not_found'],
  ])('refuses to move %s to %s (%s)', async (ref, target, key) => {
    const preview = await previewProjectTransfer(ref, target)
    expect(preview.valid).toBe(false)
    expect(preview.errors.map((error) => error.key)).toContain(key)
    await expect(transferSocketProject(ref, target)).rejects.toThrow()
    expect(executeQuery.mock.calls.every(([call]) => !/UPDATE/.test(call.query))).toBe(true)
  })

  it('leaves a branch with the project it belongs to', async () => {
    executeQuery.mockResolvedValue({ data: [{ found: true }], error: undefined })
    const preview = await previewProjectTransfer(project.ref, 'globex')
    expect(preview.errors.map((error) => error.key)).toEqual(['branch'])
  })

  it('moves the project and tells where it was', async () => {
    const result = await transferSocketProject(project.ref, 'globex')
    expect(result).toMatchObject({ from: acme, to: globex, project: { organization_id: 2 } })
    const update = executeQuery.mock.calls.find(([call]) => /UPDATE/.test(call.query))![0]
    expect(update.parameters).toEqual([project.ref, 2, 1])
    expect(emitPlatformEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'project.transferred',
        projectRef: project.ref,
        organizationIds: [1, 2],
      })
    )
  })

  it('says so when someone else moved it first', async () => {
    executeQuery.mockImplementation(async ({ query }: { query: string }) => ({
      data: /UPDATE/.test(query) ? [] : [{ found: false }],
      error: undefined,
    }))
    await expect(transferSocketProject(project.ref, 'globex')).rejects.toMatchObject({
      status: 409,
    })
  })
})

// Moving a project to another organization of the same server.
//
// Only the owner changes. The project's ID, addresses, keys, data, custom domains and
// backups are named after the project and stay as they are, so apps that use it notice
// nothing. What changes is who sees it: the members of the new organization.

import {
  getSocketOrganizationBySlug,
  getSocketOrganizationMembers,
  getSocketProjectByRef,
} from './metadata'
import { runWithDefaultStack } from './project-stack'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'

function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export class ProjectTransferError extends Error {
  constructor(
    public key: string,
    message: string,
    public status = 400
  ) {
    super(message)
  }
}

type Note = { key: string; message: string }

/** The answer the dashboard's transfer dialog reads. */
export type ProjectTransferPreview = {
  valid: boolean
  errors: Note[]
  warnings: Note[]
  info: Note[]
  // The dialog is shared with the hosted product, which lists members here
  members_exceeding_free_project_limit: { name: string; limit: number }[]
  source_organization: { slug: string; name: string } | null
  target_organization: { slug: string; name: string } | null
}

type Organization = { id: number; slug: string; name: string }

async function organizationOfId(id: number): Promise<Organization | null> {
  const { data } = await executeQuery<Organization>({
    query: `SELECT id, slug, name FROM _socket_metadata.organizations WHERE id = $1`,
    parameters: [id],
  })
  return data?.[0] ?? null
}

async function readTransfer(ref: string, targetSlug: unknown) {
  if (ref === 'default') {
    throw new ProjectTransferError(
      'default_project',
      "The default project is this server's main database and stays with its organization."
    )
  }
  const project = await getSocketProjectByRef(ref)
  if (!project || project.removed_at) {
    throw new ProjectTransferError('project_not_found', 'This project does not exist', 404)
  }
  if (typeof targetSlug !== 'string' || !targetSlug.trim()) {
    throw new ProjectTransferError('target_missing', 'Choose the organization to move it to')
  }
  const target = await getSocketOrganizationBySlug(targetSlug.trim())
  if (!target) {
    throw new ProjectTransferError('target_not_found', 'This organization does not exist', 404)
  }
  const source = await organizationOfId(project.organization_id)
  if (target.id === project.organization_id) {
    throw new ProjectTransferError(
      'same_organization',
      `The project already belongs to ${target.name}`
    )
  }
  return { project, source, target }
}

const people = (count: number) => (count === 1 ? '1 member' : `${count} members`)

export async function previewProjectTransfer(
  ref: string,
  targetSlug: unknown
): Promise<ProjectTransferPreview> {
  const empty = { warnings: [], info: [], members_exceeding_free_project_limit: [] }
  let transfer: Awaited<ReturnType<typeof readTransfer>>
  try {
    transfer = await readTransfer(ref, targetSlug)
  } catch (error) {
    if (!(error instanceof ProjectTransferError)) throw error
    return {
      ...empty,
      valid: false,
      errors: [{ key: error.key, message: error.message }],
      source_organization: null,
      target_organization: null,
    }
  }
  const { project, source, target } = transfer
  const [sourceMembers, targetMembers] = await Promise.all([
    source ? getSocketOrganizationMembers(source.slug).catch(() => []) : [],
    getSocketOrganizationMembers(target.slug).catch(() => []),
  ])
  const targetEmails = new Set(targetMembers.map((member) => member.primary_email))
  const losing = sourceMembers.filter((member) => !targetEmails.has(member.primary_email)).length

  const warnings: Note[] = []
  if (losing > 0) {
    warnings.push({
      key: 'members_lose_access',
      message: `${people(losing)} of ${source?.name ?? 'the current organization'} ${losing === 1 ? 'is' : 'are'} not in ${target.name} and will no longer see this project.`,
    })
  }
  return {
    ...empty,
    valid: true,
    errors: [],
    warnings,
    info: [
      {
        key: 'members_gain_access',
        message: `${people(targetMembers.length)} of ${target.name} will see ${project.name}.`,
      },
      {
        key: 'nothing_else_changes',
        message:
          'The project ID, its addresses, API keys, data, custom domains and backups stay the same. Apps that use the project are not interrupted.',
      },
    ],
    source_organization: source ? { slug: source.slug, name: source.name } : null,
    target_organization: { slug: target.slug, name: target.name },
  }
}

/** Moves the project. Returns what the dashboard needs to open it in its new place. */
export async function transferProject(ref: string, targetSlug: unknown) {
  const { project, source, target } = await readTransfer(ref, targetSlug)
  const { data, error } = await executeQuery<{ ref: string }>({
    // The organization it is in now is part of the condition: two people moving the same
    // project at once cannot both succeed
    query: `
      UPDATE _socket_metadata.projects SET organization_id = $1
      WHERE ref = $2 AND organization_id = $3 AND removed_at IS NULL
      RETURNING ref`,
    parameters: [target.id, ref, project.organization_id],
  })
  if (error) throw new Error(error.message || 'The project could not be moved')
  if (!data?.length) {
    throw new ProjectTransferError(
      'changed_meanwhile',
      'The project was moved or deleted in the meantime. Reload the page.',
      409
    )
  }
  return {
    ref,
    name: project.name,
    source_organization: source ? { slug: source.slug, name: source.name } : null,
    target_organization: { slug: target.slug, name: target.name },
  }
}

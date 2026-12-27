// Moving a project to another organization of this server.
//
// An organization is a group of projects and the people who work on them. Nothing a project
// runs on is named after its organization, so moving one is a change of one row: its address,
// keys, containers and data stay as they are, and apps that use it notice nothing.

import {
  ensureMetadataSchema,
  getSocketOrganizationBySlug,
  getSocketOrganizationInvitations,
  getSocketOrganizations,
  getSocketProjectByRef,
  type SocketOrganization,
  type SocketProject,
} from './metadata'
import { emitPlatformEvent } from './platform-webhooks/deliver'
import { organizationData, projectData } from './platform-webhooks/events'
import { runWithDefaultStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'

// Socket's own tables are in the default database, whatever project a request is about
function metadataQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeQuery<T>(options))
}

type Remark = { key: string; message: string }

/** What the transfer dialog shows. The shape is the one of Supabase's preview route. */
export type TransferPreview = {
  valid: boolean
  errors: Remark[]
  warnings: Remark[]
  info: Remark[]
  members_exceeding_free_project_limit: { name: string; limit: number }[]
  source_subscription_plan: string
  target_subscription_plan: string
}

export class ProjectTransferError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
    this.name = 'ProjectTransferError'
  }
}

/** The projects that older branches (schemas) are listed as. All branches go where it goes. */
const BRANCHES_OF = `
  SELECT b.project_ref || '-' || lower(b.name) FROM _socket_metadata.branches b
  WHERE NOT b.is_default`

async function isBranchOfAnother(ref: string): Promise<boolean> {
  const { data, error } = await metadataQuery<{ found: boolean }>({
    query: `SELECT $1 IN (${BRANCHES_OF}) AS found`,
    parameters: [ref],
  })
  if (error) throw error
  return data?.[0]?.found === true
}

type Checked = {
  project: SocketProject | null
  source?: SocketOrganization
  target: SocketOrganization | null
  errors: Remark[]
}

async function check(ref: string, targetSlug: string): Promise<Checked> {
  await ensureMetadataSchema()
  const errors: Remark[] = []
  const project = await getSocketProjectByRef(ref)
  const target = await getSocketOrganizationBySlug(targetSlug)
  const source = project
    ? (await getSocketOrganizations()).find(
        (organization) => Number(organization.id) === Number(project.organization_id)
      )
    : undefined

  if (!project) {
    errors.push({ key: 'project_not_found', message: 'This project does not exist.' })
  } else if (ref === 'default') {
    errors.push({
      key: 'default_project',
      message:
        'The default project is this server itself, so it stays in the first organization. Projects you created can be moved.',
    })
  } else if (project.branch_of || (await isBranchOfAnother(ref))) {
    errors.push({
      key: 'branch',
      message: 'This is a branch. Move the project it belongs to, and the branch goes with it.',
    })
  }
  if (!target) {
    errors.push({ key: 'organization_not_found', message: 'This organization does not exist.' })
  } else if (project && Number(target.id) === Number(project.organization_id)) {
    errors.push({
      key: 'same_organization',
      message: `The project is already in ${target.name}.`,
    })
  }
  return { project, source, target, errors }
}

export async function previewProjectTransfer(
  ref: string,
  targetSlug: string
): Promise<TransferPreview> {
  const { project, source, target, errors } = await check(ref, targetSlug)
  const warnings: Remark[] = []
  const info: Remark[] = []

  if (errors.length === 0 && project && target) {
    info.push({
      key: 'unchanged',
      message:
        'Its address, API keys, data, backups and settings stay the same. Apps that use it keep working, with no downtime.',
    })

    const invitations = source ? await getSocketOrganizationInvitations(source.slug) : []
    const scoped = invitations.filter((invitation) =>
      (Array.isArray(invitation.role_scoped_projects)
        ? invitation.role_scoped_projects
        : []
      ).some((id) => id === project.ref || id === project.slug)
    )
    if (scoped.length > 0) {
      warnings.push({
        key: 'invitations',
        message: `${scoped.length === 1 ? 'One open invitation' : `${scoped.length} open invitations`} of ${source!.name} ${scoped.length === 1 ? 'names' : 'name'} this project. Invite those people to ${target.name} instead.`,
      })
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    info,
    members_exceeding_free_project_limit: [],
    source_subscription_plan: 'enterprise',
    target_subscription_plan: 'enterprise',
  }
}

export async function transferSocketProject(
  ref: string,
  targetSlug: string
): Promise<{ project: SocketProject; from?: SocketOrganization; to: SocketOrganization }> {
  const { project, source, target, errors } = await check(ref, targetSlug)
  if (errors.length > 0) {
    const missing = errors.some((error) => error.key.endsWith('_not_found'))
    throw new ProjectTransferError(errors[0].message, missing ? 404 : 400)
  }

  const { data, error } = await metadataQuery<{ ref: string }>({
    // The organization it leaves is part of the condition: two people moving the same project
    // at once do not undo each other without a word
    query: `
      UPDATE _socket_metadata.projects p
      SET organization_id = $2
      WHERE (p.ref = $1 AND p.organization_id = $3 AND p.removed_at IS NULL)
         OR p.branch_of = $1
         OR (p.stack_kind IS NULL AND p.ref IN (${BRANCHES_OF} AND b.project_ref = $1))
      RETURNING p.ref
    `,
    parameters: [ref, target!.id, project!.organization_id],
  })
  if (error) throw error
  if (!data?.some((row) => row.ref === ref)) {
    throw new ProjectTransferError(
      'The project was moved or deleted in the meantime. Reload the page and try again.',
      409
    )
  }
  const moved = { ...project!, organization_id: target!.id }
  // Both organizations hear of it: the one it left as well as the one it is in now
  await emitPlatformEvent({
    type: 'project.transferred',
    projectRef: ref,
    organizationIds: [source?.id, target!.id],
    data: {
      project: projectData(moved),
      from_organization: source ? organizationData(source) : null,
      to_organization: organizationData(target!),
    },
  })
  return { project: moved, from: source, to: target! }
}

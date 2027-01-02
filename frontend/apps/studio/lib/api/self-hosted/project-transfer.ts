// Moving a project to another organization of this server.
//
// An organization is a group of projects and the people who work on them. Nothing a project
// runs on is named after its organization, so moving one is a change of one row: its address,
// keys, containers and data stay as they are, and apps that use it notice nothing.

import { assertNotSuspended, LimitError, takeProjectPlace } from './organization-limits'
import {
  ensureMetadataSchema,
  getSocketOrganizationBySlug,
  getSocketOrganizations,
  getSocketProjectByRef,
  type SocketOrganization,
  type SocketProject,
} from './metadata'
import { emitPlatformEvent } from './platform-webhooks/deliver'
import { organizationData, projectData } from './platform-webhooks/events'
import { runWithDefaultStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'
import { retireRecords } from './server-keys'
import { invalidateDirectory } from './team/directory-cache'
import { type ProjectPlace, signProjectPlace } from './team/records'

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
  if (!errors.length && source && target) {
    try {
      await assertNotSuspended(Number(source.id))
      const place = await takeProjectPlace(Number(target.id))
      place.done()
    } catch (error) {
      if (!(error instanceof LimitError)) throw error
      errors.push({ key: 'limit', message: error.message })
    }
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

  const { data: places, error: readError } = await metadataQuery<ProjectPlace>({
    query: `
      SELECT p.ref, p.organization_id, p.slug, p.previous_slugs, p.organization_signature
      FROM _socket_metadata.projects p
      WHERE p.ref = $1 OR p.branch_of = $1
         OR (p.stack_kind IS NULL AND p.ref IN (${BRANCHES_OF} AND b.project_ref = $1))
    `,
    parameters: [ref],
  })
  if (readError) throw readError
  const signed = (places ?? []).map((place) => ({
    ref: place.ref,
    signature: signProjectPlace({ ...place, organization_id: Number(target!.id) }),
  }))

  const { data, error } = await metadataQuery<{ ref: string }>({
    // The organization it leaves is part of the condition: two people moving the same project
    // at once do not undo each other without a word
    query: `
      UPDATE _socket_metadata.projects p
      SET organization_id = $2,
          organization_signature = (
            SELECT v.signature FROM jsonb_to_recordset($4::jsonb) AS v(ref TEXT, signature TEXT)
            WHERE v.ref = p.ref
          )
      WHERE (p.ref = $1 AND p.organization_id = $3 AND p.removed_at IS NULL)
         OR p.branch_of = $1
         OR (p.stack_kind IS NULL AND p.ref IN (${BRANCHES_OF} AND b.project_ref = $1))
      RETURNING p.ref
    `,
    parameters: [ref, target!.id, project!.organization_id, JSON.stringify(signed)],
  })
  if (error) throw error
  if (!data?.some((row) => row.ref === ref)) {
    throw new ProjectTransferError(
      'The project was moved or deleted in the meantime. Reload the page and try again.',
      409
    )
  }
  retireRecords((places ?? []).map((place) => place.organization_signature))
  invalidateDirectory()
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

// Branches with a stack of their own, and merging between a branch and its project.
//
// A branch is a full project stack: its own database, sign-ins, API and files. It starts
// with the structure of the project it was branched from and none of its data, unless the
// person asks for a copy. Merging carries structure only, never rows.

import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { createClient } from '@supabase/supabase-js'

import { copyAuthConfig } from '../auth-config'
import {
  BackupUnavailableError,
  createBackup,
  getBackupStatus,
  postgresMajorOf,
} from '../backups'
import {
  createSocketProject,
  deleteSocketProject,
  ensureMetadataSchema,
  executeQuery,
  getProjectStack,
  getSocketProjectByRef,
  refreshSocketProjectStatus,
} from '../metadata'
import { restoreSql, runSqlScript, startPgTool, toSchemaPattern } from '../pg-tools'
import { SCHEMALESS_DEFAULT_RIGHTS_SQL } from '../default-rights'
import { ENSURE_READ_GROUP } from '../read-scope-shared'
import { ensureReadGroup } from '../management/login-role'
import {
  hasOwnStack,
  ProvisionerError,
  runWithDefaultStack,
  runWithProjectStack,
  type ProjectStack,
} from '../project-stack'
import { executeProjectSql } from '../project-role'
import { executeQuery as executeProjectQuery } from '../query'
import { recordIsGenuine, signRecord } from '../server-keys'
import { buildPlan, type MergePlan, type Resolution } from './plan'
import { missingRolesSql, NAMED_ROLES_SQL, type NamedRole } from './roles'
import { takeSnapshot, type SchemaSnapshot } from './snapshot'

export class BranchError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message)
  }
}

export type BranchRow = {
  id: string
  project_ref: string
  name: string
  git_branch: string | null
  is_default: boolean
  status: string
  db_schema: string | null
  with_data: boolean | null
  kind: string | null
  stack_ref: string | null
  status_detail: string | null
  merged_at: string | null
  created_at: string
  updated_at: string
  signature?: string | null
}

export type MergeDirection = 'merge' | 'update'

const BRANCH_COLUMNS = `id, project_ref, name, git_branch, is_default, status, db_schema, with_data,
  kind, stack_ref, status_detail, merged_at, created_at, updated_at, signature`

export const BRANCH_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/

/** Route handlers and the scheduler are separate bundles, so share through globalThis. */
const shared = globalThis as unknown as {
  __socketBranchJobs?: Set<string>
  __socketBranchMerges?: Set<string>
}
const jobs = () => (shared.__socketBranchJobs ??= new Set<string>())
const merges = () => (shared.__socketBranchMerges ??= new Set<string>())

const query = branchQuery

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A query on Socket's own tables */
export async function branchQuery<T = any>(sql: string, parameters?: unknown[]): Promise<T[]> {
  // After an update the first request may be this one: make sure the new columns exist
  await ensureMetadataSchema()
  // Socket's own tables are in the default database, whatever project the request is about
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<T>({ query: sql, parameters })
  )
  if (error) throw error
  return data ?? []
}

export async function getBranchRow(idOrRef: string): Promise<BranchRow | null> {
  const rows = await query<BranchRow>(
    `SELECT ${BRANCH_COLUMNS} FROM _socket_metadata.branches
     WHERE id = $1 OR stack_ref = $1
     ORDER BY (id = $1) DESC LIMIT 1`,
    [idOrRef]
  )
  if (rows[0] && !isGenuineBranch(rows[0])) {
    throw new BranchError(409, 'The record of this branch was changed outside the dashboard.')
  }
  return rows[0] ?? null
}

type BranchLink = Pick<BranchRow, 'id' | 'project_ref' | 'stack_ref' | 'signature'>
const branchFields = (row: BranchLink) => [row.id, row.project_ref, row.stack_ref]

/** Which stack is a branch of which project is signed: merging and deleting rely on it */
export const isGenuineBranch = (row: BranchLink) =>
  !row.stack_ref || recordIsGenuine(row.signature, 'branch', branchFields(row))

export const isStackBranch = (branch: Pick<BranchRow, 'kind' | 'stack_ref'> | null | undefined) =>
  !!branch && branch.kind === 'stack' && !!branch.stack_ref

async function setBranchStatus(id: string, status: string, detail: string | null) {
  await query(
    `UPDATE _socket_metadata.branches SET status = $2, status_detail = $3, updated_at = NOW() WHERE id = $1`,
    [id, status, detail]
  )
}

/**
 * Writes the starting point of a branch. A snapshot can be larger than the database tools
 * service accepts in one request, so it goes through psql.
 */
async function saveBase(id: string, snapshot: SchemaSnapshot, extra = '') {
  const tag = `$snap_${crypto.randomBytes(8).toString('hex')}$`
  const sql = `UPDATE _socket_metadata.branches SET base_snapshot = ${tag}${JSON.stringify(snapshot)}${tag}::jsonb, updated_at = NOW()${extra} WHERE id = '${id.replace(/'/g, "''")}';\n`
  await runWithDefaultStack(() => restoreSql(Readable.from([Buffer.from(sql, 'utf8')])))
}

/**
 * Schemas of the default database that hold a project or branch of the older kind. They are
 * not part of the default project's own structure, so a branch of it does not get them.
 */
export async function foreignSchemas(projectRef: string): Promise<string[]> {
  // The tables of the AI service are its own, in the default project and in every project
  // that has AI switched on
  if (projectRef !== 'default') return ['ai']
  const rows = await query<{ db_schema: string }>(
    `SELECT db_schema FROM _socket_metadata.projects
       WHERE db_schema IS NOT NULL AND db_schema <> 'public' AND stack_kind IS DISTINCT FROM 'stack'
     UNION
     SELECT db_schema FROM _socket_metadata.branches
       WHERE db_schema IS NOT NULL AND db_schema <> 'public' AND kind IS DISTINCT FROM 'stack'`
  )
  return [...rows.map((row) => row.db_schema), 'ai']
}

const snapshotOf = (stack: ProjectStack, excluded: string[] = []) =>
  runWithProjectStack(stack, () => takeSnapshot(excluded))

const reloadApi = (stack: ProjectStack) =>
  runWithProjectStack(stack, () =>
    executeProjectQuery({ query: `NOTIFY pgrst, 'reload schema'` })
  ).catch(() => {})

// ---------------------------------------------------------------------------
// Making a branch
// ---------------------------------------------------------------------------

export async function createStackBranch({
  projectRef,
  branchName,
  gitBranch,
  withData = false,
}: {
  projectRef: string
  branchName: string
  gitBranch?: string
  /** Copy the rows, the users and the files of the project. Off unless asked for. */
  withData?: boolean
}): Promise<BranchRow> {
  const name = branchName.trim()
  if (!BRANCH_NAME_PATTERN.test(name) || name.toLowerCase() === 'main') {
    throw new BranchError(
      400,
      'A branch name has 1 to 40 letters, digits, "-" and "_", starts with a letter or digit, and is not "main".'
    )
  }

  const parent = await getSocketProjectByRef(projectRef)
  if (!parent) throw new BranchError(404, 'Project not found')
  if (parent.branch_of) {
    throw new BranchError(400, 'This is a branch. Make the new branch from its project.')
  }
  if (projectRef !== 'default' && !hasOwnStack(parent)) {
    throw new BranchError(
      400,
      'This project is of the older kind that shares the default database, and it cannot have branches with a database of their own.'
    )
  }
  if (parent.status === 'INACTIVE' || parent.status === 'PAUSING') {
    throw new BranchError(409, 'This project is paused. Resume it, then make the branch.')
  }

  const taken = await query(
    `SELECT 1 FROM _socket_metadata.branches WHERE project_ref = $1 AND lower(name) = lower($2)`,
    [projectRef, name]
  )
  if (taken.length)
    throw new BranchError(409, `This project already has a branch called "${name}".`)

  let project
  try {
    project = await createSocketProject({
      name: `${parent.name} (${name})`,
      organizationId: parent.organization_id,
      branchOf: projectRef,
      // A branch is for trying things out, so its database is the same as that of its project
      postgres: await postgresMajorOf(projectRef),
    })
  } catch (error) {
    if (error instanceof ProvisionerError && error.status === 409) {
      throw new BranchError(
        409,
        `${error.message} A branch has a database of its own, so it counts like a project.`
      )
    }
    throw error
  }

  const id = `br_${project.ref}`
  try {
    await query(
      `INSERT INTO _socket_metadata.branches (
         id, project_ref, name, git_branch, is_default, status, preview_project_status,
         db_schema, persistent, with_data, kind, stack_ref, status_detail, signature
       ) VALUES ($1, $2, $3, $4, FALSE, 'CREATING_PROJECT', 'COMING_UP', 'public', TRUE, $5, 'stack', $6, $7, $8)`,
      [
        id,
        projectRef,
        name,
        gitBranch || name,
        withData,
        project.ref,
        'Starting the database',
        signRecord('branch', branchFields({ id, project_ref: projectRef, stack_ref: project.ref })),
      ]
    )
  } catch (error) {
    await deleteSocketProject(project.ref).catch(() => {})
    throw error
  }

  void finishBranch(id).catch((error) => console.error(`Branch ${id} failed:`, error))
  return (await getBranchRow(id))!
}

/** Everything after the containers were asked for. Runs in the background. */
async function finishBranch(id: string) {
  if (jobs().has(id)) return
  jobs().add(id)
  try {
    const branch = await getBranchRow(id)
    if (!branch || !isStackBranch(branch)) return
    const ref = branch.stack_ref!

    // 1. Wait for the stack
    const deadline = Date.now() + 15 * 60 * 1000
    let stumbles = 0
    for (;;) {
      let state: Awaited<ReturnType<typeof refreshSocketProjectStatus>>
      try {
        state = await refreshSocketProjectStatus(ref)
        stumbles = 0
      } catch (error) {
        // Two stacks that come up in the same second can both hand the gateway its new
        // routes, and one of them is turned away. Asking again settles it.
        if (++stumbles > 5 || Date.now() > deadline) throw error
        await sleep(3000)
        continue
      }
      if (!state) throw new Error('The branch was removed while it was being made')
      if (state.status === 'ACTIVE_HEALTHY') break
      if (state.status === 'INIT_FAILED') {
        throw new Error(state.detail || 'The services of the branch did not start')
      }
      if (Date.now() > deadline) throw new Error('The services of the branch did not start in time')
      await setBranchStatus(id, 'CREATING_PROJECT', state.detail || 'Starting the services')
      await sleep(3000)
    }

    const parentStack = await getProjectStack(branch.project_ref)
    const branchStack = await getProjectStack(ref)
    const excluded = await foreignSchemas(branch.project_ref)

    // 2. Structure, and rows if asked for
    await setBranchStatus(id, 'RUNNING_MIGRATIONS', 'Copying tables, functions and policies')
    const wanted = await snapshotOf(parentStack, excluded)
    await copyDatabase({ parentStack, branchStack, wanted, withData: !!branch.with_data })

    // 3. What a dump of the project's own schemas leaves out: storage policies and buckets,
    //    triggers on the users table, which tables send live updates
    const before = await snapshotOf(branchStack)
    const rest = buildPlan({
      base: before,
      source: wanted,
      target: before,
      targetName: 'the branch',
    })
    if (rest.sql) await runWithProjectStack(branchStack, () => runSqlScript(rest.sql))

    // 4. Sign-in settings changed in the dashboard
    copyAuthSettings(parentStack, branchStack)

    // 5. Files
    if (branch.with_data) {
      await copyFiles({
        parentStack,
        branchStack,
        onProgress: (text) => setBranchStatus(id, 'RUNNING_MIGRATIONS', text),
      })
    }

    // 6. Remember where the branch started. A merge carries over what changed since.
    const base = await snapshotOf(branchStack)
    await saveBase(
      id,
      base,
      `, status = 'MIGRATIONS_PASSED', preview_project_status = 'ACTIVE_HEALTHY', status_detail = NULL`
    )
    await reloadApi(branchStack)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await setBranchStatus(id, 'MIGRATIONS_FAILED', message.slice(0, 2000)).catch(() => {})
    throw error
  } finally {
    jobs().delete(id)
  }
}

const userSchemas = (snapshot: SchemaSnapshot) =>
  Object.values(snapshot.objects)
    .filter((object) => object.kind === 'schema')
    .map((object) => object.name)

async function copyDatabase({
  parentStack,
  branchStack,
  wanted,
  withData,
}: {
  parentStack: ProjectStack
  branchStack: ProjectStack
  wanted: SchemaSnapshot
  withData: boolean
}) {
  // Extensions and schemas first: the tables that follow use their types
  const fresh = await snapshotOf(branchStack)
  const only = (snapshot: SchemaSnapshot): SchemaSnapshot => ({
    ...snapshot,
    objects: Object.fromEntries(
      Object.entries(snapshot.objects).filter(
        ([, object]) =>
          object.kind === 'extension' ||
          object.kind === 'schema' ||
          // Who may make things in a schema has to be known before a table goes to its owner
          (object.kind === 'grant' && object.def.on === 'SCHEMA')
      )
    ),
  })
  const roles = await runWithProjectStack(parentStack, () =>
    executeProjectQuery<NamedRole>({ query: NAMED_ROLES_SQL, readOnly: true })
  )
  if (roles.error) throw new Error(`Could not read the project's roles: ${roles.error.message}`)
  const makeRoles = missingRolesSql(roles.data ?? [])
  if (makeRoles) await runWithProjectStack(branchStack, () => runSqlScript(makeRoles))

  const groundwork = buildPlan({ base: only(fresh), source: only(wanted), target: only(fresh) })
  if (groundwork.sql) await runWithProjectStack(branchStack, () => runSqlScript(groundwork.sql))

  // A dump carries grants made out to the read group, so the group must exist in the branch's
  // database before the restore below references it. Roles are cluster-global, but a stack branch
  // is its own database cluster, so it is created here rather than assumed from the parent.
  await runWithProjectStack(branchStack, () => runSqlScript(ENSURE_READ_GROUP))

  const pipeInto = async (
    args: string[],
    asOwner = false,
    scopeDefaultRights: 'keep-target' | 'source-wins' | false = false
  ) => {
    const dump = runWithProjectStack(parentStack, () => startPgTool('pg_dump', args))
    dump.process.stdin?.end()
    await runWithProjectStack(branchStack, () =>
      restoreSql(dump.process.stdout as Readable, dump.done, { asOwner, scopeDefaultRights })
    )
  }

  // Bring the read group's grants up to date in the new branch database: the restore may have
  // brought the group a broad-read membership or left a table ungranted, so this strips the
  // membership and grants the project's own tables. Best-effort; a later read heals any gap.
  try {
    await runWithProjectStack(branchStack, () => ensureReadGroup())
  } catch (err) {
    console.error('Read-group refresh after branch restore failed; a read will refresh it:', err)
  }

  if (withData) {
    // Users first: rows of the project's tables point at them
    await pipeInto([
      '--data-only',
      '--table=auth.users',
      '--table=auth.identities',
      '--no-publications',
      '--no-subscriptions',
    ])
  }

  const schemas = userSchemas(wanted)
  if (schemas.length === 0) return
  // As the owner of the project: a table's checks and columns can call functions a person wrote.
  // scopeDefaultRights 'source-wins': this dump creates the user schemas' objects, so suspend the
  // owner's default privileges while it loads, then let the dump's own default-privilege statements
  // stand, so the branch ends with exactly the parent's policy. A function or table the parent had
  // closed to anon/authenticated arrives closed, and one the parent left open arrives open.
  await pipeInto(
    [
      ...(withData ? [] : ['--schema-only']),
      ...schemas.map((schema) => `--schema=${toSchemaPattern(schema)}`),
      '--no-publications',
      '--no-subscriptions',
    ],
    true,
    'source-wins'
  )

  // pg_dump with --schema leaves out default privileges that belong to no schema, so a schema-less
  // change the parent made (for example REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC) would not reach the
  // branch. Read the owner's schema-less default privileges from the parent and apply them here, so
  // the branch keeps exactly the parent's policy. A database at the built-in default returns nothing.
  // This is not best-effort: if it fails the branch would be more open than its parent, so fail the
  // copy with a clear message, as any other failed step does.
  const { data, error } = await runWithProjectStack(parentStack, () =>
    executeProjectQuery<{ stmt: string }>({ query: SCHEMALESS_DEFAULT_RIGHTS_SQL, asOwner: true })
  )
  if (error) {
    throw new Error(`Could not read the parent's default privileges for the branch: ${error.message}`)
  }
  for (const row of data ?? []) {
    const applied = await runWithProjectStack(branchStack, () =>
      executeProjectQuery({ query: row.stmt, asOwner: true })
    )
    if (applied.error) {
      throw new Error(
        `Could not set the parent's default privileges on the branch: ${applied.error.message}`
      )
    }
  }
}

function copyAuthSettings(parentStack: ProjectStack, branchStack: ProjectStack) {
  try {
    copyAuthConfig(parentStack, branchStack)
  } catch (error) {
    // The branch works with the default sign-in settings; say so instead of failing it
    console.error('Could not copy the sign-in settings to a branch:', error)
  }
}

type StoredObject = {
  bucket_id: string
  name: string
  owner_id: string | null
  metadata: { mimetype?: string; cacheControl?: string } | null
}

async function copyFiles({
  parentStack,
  branchStack,
  onProgress,
}: {
  parentStack: ProjectStack
  branchStack: ProjectStack
  onProgress: (text: string) => Promise<void>
}) {
  const { data, error } = await runWithProjectStack(parentStack, () =>
    executeProjectQuery<StoredObject>({
      query: `SELECT bucket_id, name, owner_id, metadata FROM storage.objects ORDER BY bucket_id, name`,
      readOnly: true,
    })
  )
  if (error) throw error
  const objects = (data ?? []).filter((object) => !object.name.endsWith('.emptyFolderPlaceholder'))
  if (objects.length === 0) return

  const options = { auth: { persistSession: false, autoRefreshToken: false } }
  const from = createClient(parentStack.apiUrl, parentStack.serviceKey, options)
  const to = createClient(branchStack.apiUrl, branchStack.serviceKey, options)

  let done = 0
  const failed: string[] = []
  const queue = [...objects]
  const worker = async () => {
    for (let object = queue.shift(); object; object = queue.shift()) {
      const label = `${object.bucket_id}/${object.name}`
      try {
        const download = await from.storage.from(object.bucket_id).download(object.name)
        if (download.error) throw download.error
        const upload = await to.storage.from(object.bucket_id).upload(object.name, download.data, {
          upsert: true,
          contentType: object.metadata?.mimetype || 'application/octet-stream',
          cacheControl: (object.metadata?.cacheControl || '').replace(/^max-age=/, '') || undefined,
        })
        if (upload.error) throw upload.error
      } catch (error) {
        failed.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
      }
      done += 1
      if (done % 25 === 0) await onProgress(`Copying files (${done} of ${objects.length})`)
    }
  }
  await onProgress(`Copying files (0 of ${objects.length})`)
  await Promise.all(Array.from({ length: 4 }, worker))

  if (failed.length) {
    throw new Error(
      `${failed.length} of ${objects.length} files could not be copied. First: ${failed[0]}`
    )
  }

  // An upload with the service key has no owner, so give each file its owner back
  const owned = objects.filter((object) => object.owner_id)
  for (let at = 0; at < owned.length; at += 500) {
    const chunk = owned.slice(at, at + 500)
    await runWithProjectStack(branchStack, () =>
      // A trigger that a person put on this table runs with it
      executeProjectSql({
        query: `
          UPDATE storage.objects o SET owner_id = v.owner_id, owner = v.owner_id::uuid
          FROM jsonb_to_recordset($1::jsonb) AS v(bucket_id text, name text, owner_id text)
          WHERE o.bucket_id = v.bucket_id AND o.name = v.name`,
        parameters: [
          JSON.stringify(
            chunk.map(({ bucket_id, name, owner_id }) => ({ bucket_id, name, owner_id }))
          ),
        ],
      })
    )
  }
}

/**
 * Marks branches as failed whose making was cut off, for example by a restart of Studio.
 * Called by the scheduler.
 */
export async function failAbandonedBranches() {
  const rows = await query<{ id: string }>(
    `SELECT id FROM _socket_metadata.branches
     WHERE kind = 'stack' AND status IN ('CREATING_PROJECT', 'RUNNING_MIGRATIONS')
       AND updated_at < NOW() - INTERVAL '3 minutes'`
  )
  for (const { id } of rows) {
    if (jobs().has(id)) continue
    await setBranchStatus(
      id,
      'MIGRATIONS_FAILED',
      'Socket was restarted while this branch was being made. Delete it and make it again.'
    )
  }
}

export async function deleteStackBranch(branch: BranchRow) {
  if (jobs().has(branch.id)) {
    throw new BranchError(409, 'This branch is still being made. Delete it when that has finished.')
  }
  // The containers go now; the data is kept for 7 days, like a deleted project's
  const project = await getSocketProjectByRef(branch.stack_ref!)
  if (project) await deleteSocketProject(branch.stack_ref!)
  await query(`DELETE FROM _socket_metadata.branches WHERE id = $1`, [branch.id])
}

/**
 * The branches of a project that is being deleted go with it: nobody could reach them any more,
 * and they would go on using memory. Their data is kept as long as the project's.
 */
export async function deleteBranchesOf(ref: string) {
  const rows = await query<BranchRow>(
    `SELECT ${BRANCH_COLUMNS} FROM _socket_metadata.branches
     WHERE project_ref = $1 AND kind = 'stack' AND stack_ref IS NOT NULL`,
    [ref]
  )
  for (const branch of rows.filter(isGenuineBranch)) {
    await deleteStackBranch(branch).catch((error) =>
      console.error(`Branch ${branch.name} of the deleted project ${ref} is still there:`, error)
    )
  }
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

export type MergePreview = {
  branch: { id: string; name: string; ref: string; projectRef: string }
  direction: MergeDirection
  plan: MergePlan
  /** The script was run against the real database and rolled back */
  check: { state: 'passed' | 'failed' | 'skipped'; message?: string }
  backups: { enabled: boolean }
}

type Sides = {
  branch: BranchRow
  base: SchemaSnapshot
  source: SchemaSnapshot
  target: SchemaSnapshot
  sourceStack: ProjectStack
  targetStack: ProjectStack
  targetName: string
}

async function loadSides(idOrRef: string, direction: MergeDirection): Promise<Sides> {
  const branch = await getBranchRow(idOrRef)
  if (!branch) throw new BranchError(404, 'Branch not found')
  if (!isStackBranch(branch)) {
    throw new BranchError(
      400,
      "This branch is of the older kind, a schema inside the project's database. It has no merge. Its tables are still there: copy what you need with the SQL editor, or make a new branch."
    )
  }
  if (branch.status !== 'MIGRATIONS_PASSED') {
    throw new BranchError(409, 'This branch is not ready yet.')
  }
  const rows = await query<{ base_snapshot: SchemaSnapshot | null }>(
    `SELECT base_snapshot FROM _socket_metadata.branches WHERE id = $1`,
    [branch.id]
  )
  const base = rows[0]?.base_snapshot
  if (!base) throw new BranchError(409, 'This branch has no starting point recorded.')

  const projectStack = await getProjectStack(branch.project_ref)
  const branchStack = await getProjectStack(branch.stack_ref!)
  if (branchStack.kind !== 'stack') throw new BranchError(409, 'The stack of this branch is gone.')
  const excluded = await foreignSchemas(branch.project_ref)
  const [project, own] = await Promise.all([
    snapshotOf(projectStack, excluded),
    snapshotOf(branchStack),
  ])

  return direction === 'merge'
    ? {
        branch,
        base,
        source: own,
        target: project,
        sourceStack: branchStack,
        targetStack: projectStack,
        targetName: 'production',
      }
    : {
        branch,
        base,
        source: project,
        target: own,
        sourceStack: projectStack,
        targetStack: branchStack,
        targetName: 'the branch',
      }
}

/** Never wait long behind someone else's lock, and never hold one for long while only checking. */
const CHECK_LIMITS = "SET lock_timeout = '3s';\nSET statement_timeout = '30s';\n"
const APPLY_LIMITS = "SET lock_timeout = '15s';\n"

export async function previewMerge(
  idOrRef: string,
  {
    direction = 'merge',
    resolutions = {},
  }: { direction?: MergeDirection; resolutions?: Record<string, Resolution> } = {}
): Promise<MergePreview> {
  const sides = await loadSides(idOrRef, direction)
  const plan = buildPlan({ ...sides, resolutions })

  let check: MergePreview['check'] = { state: 'skipped' }
  if (plan.sql && plan.conflicts.length === 0) {
    try {
      await runWithProjectStack(sides.targetStack, () =>
        runSqlScript(CHECK_LIMITS + plan.sql, { dryRun: true })
      )
      check = { state: 'passed' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      check = /lock timeout|statement timeout/i.test(message)
        ? {
            state: 'skipped',
            message:
              'The changes could not be tried out in time, because the database is busy or a table is large.',
          }
        : { state: 'failed', message }
    }
  }

  const backups = await runWithProjectStack(sides.targetStack, () => getBackupStatus())
  return {
    branch: {
      id: sides.branch.id,
      name: sides.branch.name,
      ref: sides.branch.stack_ref!,
      projectRef: sides.branch.project_ref,
    },
    direction,
    plan,
    check,
    backups: { enabled: backups.enabled },
  }
}

export type MergeResult = {
  merged: boolean
  steps: number
  backup: string | null
  message: string
}

export async function applyMerge(
  idOrRef: string,
  {
    direction = 'merge',
    hash,
    confirmed = [],
    resolutions = {},
  }: {
    direction?: MergeDirection
    /** The hash of the plan the person looked at */
    hash: string
    /** The ids of the data-losing steps the person said yes to */
    confirmed?: string[]
    resolutions?: Record<string, Resolution>
  }
): Promise<MergeResult> {
  const first = await getBranchRow(idOrRef)
  if (!first) throw new BranchError(404, 'Branch not found')
  const lock = first.project_ref
  if (merges().has(lock)) {
    throw new BranchError(
      409,
      'Another merge of this project is running. Try again when it is done.'
    )
  }
  merges().add(lock)

  let record: number | null = null
  try {
    const sides = await loadSides(idOrRef, direction)
    const plan = buildPlan({ ...sides, resolutions })
    const where = sides.targetName

    if (plan.hash !== hash) {
      throw new BranchError(
        409,
        'Something changed since these changes were shown. Look at them again before merging.',
        { reason: 'stale' }
      )
    }
    if (plan.conflicts.length) {
      throw new BranchError(409, 'Both sides changed the same things. Choose a version for each.', {
        reason: 'conflicts',
        conflicts: plan.conflicts.map((conflict) => conflict.key),
      })
    }
    const unconfirmed = plan.steps.filter(
      (step) => step.destructive && !confirmed.includes(step.id)
    )
    if (unconfirmed.length) {
      throw new BranchError(
        409,
        `${unconfirmed.length === 1 ? 'One change deletes or converts' : `${unconfirmed.length} changes delete or convert`} data in ${where}. Confirm each of them to go on.`,
        { reason: 'unconfirmed', steps: unconfirmed.map((step) => step.id) }
      )
    }
    if (!plan.sql) {
      return { merged: false, steps: 0, backup: null, message: 'There is nothing to merge.' }
    }

    // Back up before the first change. No backup, no merge.
    let backup: string
    try {
      const file = await runWithProjectStack(sides.targetStack, () => createBackup('manual'))
      backup = file.name
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new BranchError(
        error instanceof BackupUnavailableError ? 409 : 500,
        `Nothing was changed, because ${where} could not be backed up first: ${reason}`,
        { reason: 'backup' }
      )
    }

    const rows = await query<{ id: number }>(
      `INSERT INTO _socket_metadata.branch_merges
         (project_ref, branch_id, branch_name, direction, status, steps, sql, backup_name)
       VALUES ($1, $2, $3, $4, 'running', $5::jsonb, $6, $7) RETURNING id`,
      [
        sides.branch.project_ref,
        sides.branch.id,
        sides.branch.name,
        direction,
        JSON.stringify(
          plan.steps.map(({ id, title, destructive }) => ({ id, title, destructive }))
        ),
        plan.sql,
        backup,
      ]
    )
    record = rows[0]?.id ?? null

    // One transaction: either every change is made, or none
    try {
      await runWithProjectStack(sides.targetStack, () => runSqlScript(APPLY_LIMITS + plan.sql))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (record !== null) {
        await query(
          `UPDATE _socket_metadata.branch_merges SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`,
          [record, reason.slice(0, 4000)]
        ).catch(() => {})
      }
      throw new BranchError(
        500,
        `The merge stopped and ${where} was left exactly as it was. The database said: ${reason}`,
        { reason: 'failed', backup }
      )
    }

    // From here on both sides agree on what the source held, so that is the new starting point
    await saveBase(
      sides.branch.id,
      sides.source,
      direction === 'merge' ? ', merged_at = NOW()' : ''
    )
    if (record !== null) {
      await query(
        `UPDATE _socket_metadata.branch_merges SET status = 'done', finished_at = NOW() WHERE id = $1`,
        [record]
      ).catch(() => {})
    }
    await reloadApi(sides.targetStack)

    return {
      merged: true,
      steps: plan.steps.length,
      backup,
      message: `${plan.steps.length === 1 ? '1 change was' : `${plan.steps.length} changes were`} made in ${where}. The backup taken just before is ${backup}.`,
    }
  } finally {
    merges().delete(lock)
  }
}

export type MergeRecord = {
  id: number
  branch_name: string
  direction: MergeDirection
  status: 'running' | 'done' | 'failed'
  steps: { id: string; title: string; destructive: boolean }[] | null
  backup_name: string | null
  error: string | null
  started_at: string
  finished_at: string | null
}

export async function listMerges(projectRef: string): Promise<MergeRecord[]> {
  return query<MergeRecord>(
    `SELECT id, branch_name, direction, status, steps, backup_name, error, started_at, finished_at
     FROM _socket_metadata.branch_merges WHERE project_ref = $1 ORDER BY id DESC LIMIT 50`,
    [projectRef]
  )
}

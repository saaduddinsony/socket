// The chats of Project Copilot, and the changes it proposed.
//
// They are kept in Socket's own database, for every project of the server. A chat belongs to
// one person in one project, and is looked up by all three. Its text can hold rows of the
// project, so it is sealed: SQL on the first project reaches this table, but not what it says.

import crypto from 'node:crypto'

import { ensureMetadataSchema } from '../metadata'
import { runWithDefaultStack } from '../project-stack'
import { executeQuery } from '../query'
import { isSealedRecord, readSecret, storeSecret } from '../server-keys'
import { SERVER_LOGIN_ID } from '../team/roles'
import { CopilotError } from './copilot-error'

/** Whose chat in which project. Both come from the server, never from the body of a request. */
export type Owner = { projectRef: string; member: string }

export type ChangeStatus = 'waiting' | 'running' | 'done' | 'failed' | 'dismissed'

export type ChangeResult = {
  /** Rows the last statement gave back, at most a few */
  rows?: Record<string, unknown>[]
  rowCount?: number
  error?: string
  /** Nobody knows whether it ran */
  unsure?: boolean
}

export type Change = {
  id: string
  message_id: string
  title: string
  explanation: string
  sql: string
  removes: boolean
  status: ChangeStatus
  result: ChangeResult | null
  created_at: string
  decided_at: string | null
}

export type Message = {
  id: string
  session_id: string
  role: 'user' | 'assistant'
  content: string
  guide_event: { sequence_id: string } | null
  created_at: string
  /** Whether the answer was written while Copilot could read rows, so that it may hold some */
  saw_rows?: boolean | null
  /** `kept_version` of the settings it was written under */
  kept_version?: number | null
  changes: Change[]
}

/** A column of the project, by its names */
export type KeptColumn = { schema: string; table: string; column: string }

export type Settings = {
  model: string
  read_rows: boolean
  /** Columns that an administrator keeps from Copilot, besides those with the name of a secret */
  kept_columns: KeptColumn[]
  /** Goes up with every column that is added, so that older answers can be told apart */
  kept_version: number
}

async function sql<T>(query: string, parameters: unknown[]): Promise<T[]> {
  return runWithDefaultStack(async () => {
    await ensureMetadataSchema()
    const { data, error } = await executeQuery<T>({ query, parameters })
    if (error) throw error
    return data
  })
}

const newId = (kind: string) => `${kind}_${crypto.randomUUID()}`
const UNREADABLE = '(This text cannot be opened any more.)'
const open = (text: string, id: string) => readSecret(text, `copilot:${id}`) ?? UNREADABLE
const seal = (text: string, id: string) => storeSecret(text, `copilot:${id}`)

// --- Sessions ------------------------------------------------------------------------------

export async function currentSession(owner: Owner): Promise<{ id: string; created_at: string }> {
  // A chat from before chats had an owner was made with the one login there was then
  const legacy = owner.member === SERVER_LOGIN_ID
  const [found] = await sql<{ id: string; created_at: string }>(
    `SELECT id, created_at FROM _socket_metadata.copilot_sessions
     WHERE project_ref = $1 AND (member = $2 OR ($3::boolean AND member IS NULL))
     ORDER BY updated_at DESC LIMIT 1`,
    [owner.projectRef, owner.member, legacy]
  )
  if (found) return found
  const [made] = await sql<{ id: string; created_at: string }>(
    `INSERT INTO _socket_metadata.copilot_sessions (id, project_ref, member)
     VALUES ($1, $2, $3) RETURNING id, created_at`,
    [newId('session'), owner.projectRef, owner.member]
  )
  return made
}

/** Refuses a chat of another project or another person as if it did not exist. */
export async function assertSession(owner: Owner, sessionId: string): Promise<void> {
  const [found] = await sql(
    `SELECT 1 FROM _socket_metadata.copilot_sessions
     WHERE id = $1 AND project_ref = $2
       AND (member = $3 OR ($4::boolean AND member IS NULL))`,
    [sessionId, owner.projectRef, owner.member, owner.member === SERVER_LOGIN_ID]
  )
  if (!found) throw new CopilotError(404, 'no_session', 'This chat does not exist any more.')
}

export async function deleteSession(owner: Owner, sessionId: string): Promise<void> {
  await assertSession(owner, sessionId)
  await sql(`DELETE FROM _socket_metadata.copilot_sessions WHERE id = $1`, [sessionId])
}

/** Everything of a project that is deleted for good. Messages and changes go with their chat. */
export async function deleteCopilotOf(projectRef: string): Promise<void> {
  await sql(`DELETE FROM _socket_metadata.copilot_sessions WHERE project_ref = $1`, [projectRef])
  await sql(`DELETE FROM _socket_metadata.copilot_settings WHERE project_ref = $1`, [projectRef])
}

// --- Messages ------------------------------------------------------------------------------

type ChangeRow = Omit<Change, 'title' | 'explanation' | 'sql' | 'result'> & {
  sealed: string
  sealed_result: string | null
}

const CHANGE_COLUMNS = `id, message_id, sealed, removes, status, sealed_result, created_at, decided_at`

const LOST_AFTER_MS = 15 * 60 * 1000
const LOST =
  'Socket stopped before the answer came. Look in the database whether it ran before you try again.'

function changeOf({ sealed, sealed_result, ...row }: ChangeRow): Change {
  const parse = <T>(text: string | null, purpose: string): T | null => {
    try {
      return text === null ? null : (JSON.parse(open(text, purpose)) as T)
    } catch {
      return null
    }
  }
  const proposed = parse<Pick<Change, 'title' | 'explanation' | 'sql'>>(sealed, row.id)
  // Socket was stopped while it ran, so nobody saw how it ended
  const lost =
    row.status === 'running' && Date.now() - Date.parse(row.decided_at ?? '') > LOST_AFTER_MS
  return {
    ...row,
    status: lost ? 'failed' : row.status,
    title: proposed?.title ?? UNREADABLE,
    explanation: proposed?.explanation ?? '',
    sql: proposed?.sql ?? '',
    result: lost
      ? { error: LOST, unsure: true }
      : parse<ChangeResult>(sealed_result, `${row.id}:result`),
  }
}

export async function listMessages(owner: Owner, sessionId: string): Promise<Message[]> {
  await assertSession(owner, sessionId)
  const [messages, changes] = await Promise.all([
    sql<Omit<Message, 'changes'>>(
      `SELECT id, session_id, role, content, guide_event, saw_rows, kept_version, created_at
       FROM _socket_metadata.copilot_messages WHERE session_id = $1 ORDER BY created_at, id`,
      [sessionId]
    ),
    sql<ChangeRow>(
      `SELECT ${CHANGE_COLUMNS} FROM _socket_metadata.copilot_changes
       WHERE session_id = $1 ORDER BY created_at, id`,
      [sessionId]
    ),
  ])
  return messages.map((message) => ({
    ...message,
    // Chats from before they were sealed hold no rows, only prepared answers
    content: isSealedRecord(message.content) ? open(message.content, message.id) : message.content,
    changes: changes.filter((change) => change.message_id === message.id).map(changeOf),
  }))
}

export async function saveMessage(
  sessionId: string,
  message: Pick<Message, 'role' | 'content'> & {
    id?: string
    guide?: string | null
    sawRows?: boolean
    keptVersion?: number
  }
): Promise<string> {
  const id = message.id ?? newId('message')
  await sql(
    `WITH touched AS (
       UPDATE _socket_metadata.copilot_sessions SET updated_at = now() WHERE id = $2
     )
     INSERT INTO _socket_metadata.copilot_messages (id, session_id, role, content, guide_event, saw_rows, kept_version, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::boolean, $7::integer, clock_timestamp())`,
    [
      id,
      sessionId,
      message.role,
      seal(message.content, id),
      message.guide ? JSON.stringify({ sequence_id: message.guide }) : null,
      message.sawRows ?? false,
      message.keptVersion ?? 0,
    ]
  )
  return id
}

export const newMessageId = () => newId('message')

// --- Changes -------------------------------------------------------------------------------

export type Proposal = Pick<Change, 'title' | 'explanation' | 'sql' | 'removes'>

export async function saveChange(
  owner: Owner,
  sessionId: string,
  messageId: string,
  { removes, ...proposal }: Proposal
): Promise<Change> {
  const id = newId('change')
  const [row] = await sql<ChangeRow>(
    `INSERT INTO _socket_metadata.copilot_changes
       (id, session_id, message_id, project_ref, member, sealed, removes, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
     RETURNING ${CHANGE_COLUMNS}`,
    [
      id,
      sessionId,
      messageId,
      owner.projectRef,
      owner.member,
      seal(JSON.stringify(proposal), id),
      removes,
    ]
  )
  return changeOf(row)
}

/**
 * Takes a change that waits, for running or dismissing it. Only one press can get it, so a
 * change runs once, however often and from however many windows the button is pressed.
 */
export async function takeChange(
  owner: Owner,
  changeId: string,
  status: 'running' | 'dismissed'
): Promise<Change> {
  const [row] = await sql<ChangeRow>(
    `UPDATE _socket_metadata.copilot_changes SET status = $4, decided_at = now()
     WHERE id = $1 AND project_ref = $2 AND member = $3 AND status = 'waiting'
     RETURNING ${CHANGE_COLUMNS}`,
    [changeId, owner.projectRef, owner.member, status]
  )
  if (!row) {
    throw new CopilotError(409, 'not_waiting', 'This change was already decided, or is gone.')
  }
  const change = changeOf(row)
  if (!change.sql) {
    throw new CopilotError(409, 'unreadable', 'This change cannot be opened any more. Ask again.')
  }
  return change
}

export async function finishChange(
  changeId: string,
  status: 'done' | 'failed',
  result: ChangeResult
): Promise<Change> {
  const [row] = await sql<ChangeRow>(
    `UPDATE _socket_metadata.copilot_changes SET status = $2, sealed_result = $3
     WHERE id = $1 RETURNING ${CHANGE_COLUMNS}`,
    [changeId, status, seal(JSON.stringify(result), `${changeId}:result`)]
  )
  return changeOf(row)
}

// --- Settings ------------------------------------------------------------------------------

export async function getSettings(projectRef: string): Promise<Settings> {
  const [row] = await sql<{ [name in keyof Settings]: Settings[name] | null }>(
    `SELECT model, read_rows, kept_columns, kept_version
     FROM _socket_metadata.copilot_settings WHERE project_ref = $1`,
    [projectRef]
  )
  return {
    model: row?.model ?? 'auto',
    read_rows: row?.read_rows === true,
    kept_columns: row?.kept_columns ?? [],
    kept_version: row?.kept_version ?? 0,
  }
}

/** Keeps a column from Copilot. Answers written before may hold values of it. */
export async function keepColumn(projectRef: string, column: KeptColumn): Promise<void> {
  await sql(
    `INSERT INTO _socket_metadata.copilot_settings (project_ref, kept_columns, kept_version, updated_at)
     VALUES ($1, jsonb_build_array($2::jsonb), 1, now())
     ON CONFLICT (project_ref) DO UPDATE
     SET kept_columns = CASE WHEN copilot_settings.kept_columns @> excluded.kept_columns
           THEN copilot_settings.kept_columns
           ELSE copilot_settings.kept_columns || excluded.kept_columns END,
         kept_version = copilot_settings.kept_version + 1,
         updated_at = now()`,
    [projectRef, JSON.stringify(column)]
  )
}

export async function releaseColumn(projectRef: string, column: KeptColumn): Promise<void> {
  await sql(
    `UPDATE _socket_metadata.copilot_settings
     SET kept_columns = coalesce((SELECT jsonb_agg(kept) FROM jsonb_array_elements(kept_columns) AS kept
           WHERE kept <> $2::jsonb), '[]'),
         updated_at = now()
     WHERE project_ref = $1`,
    [projectRef, JSON.stringify(column)]
  )
}

export async function saveSettings(
  projectRef: string,
  wanted: Partial<Pick<Settings, 'model' | 'read_rows'>>
): Promise<Settings> {
  await sql(
    `INSERT INTO _socket_metadata.copilot_settings (project_ref, model, read_rows, updated_at)
     VALUES ($1, coalesce($2, 'auto'), coalesce($3::boolean, false), now())
     ON CONFLICT (project_ref) DO UPDATE
     SET model = coalesce($2, copilot_settings.model),
         read_rows = coalesce($3::boolean, copilot_settings.read_rows),
         updated_at = now()`,
    [projectRef, wanted.model ?? null, wanted.read_rows ?? null]
  )
  return getSettings(projectRef)
}

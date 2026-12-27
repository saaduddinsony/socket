// What Project Copilot can do. Every tool runs here, on the dashboard's server, for the person
// who asked and in the project of the request. It needs the role that the same information
// needs on the dashboard's own pages: `like` names that address, and the rule of that address
// decides. So a change of the rules changes the tools with it.

import { DEFAULT_EXPOSED_SCHEMAS } from '../constants'
import { getLints } from '../lints'
import { getDebuggingOperations } from '../mcp'
import { executeProjectSql } from '../project-role'
import { assertReadOnlyAccess } from '../read-only-access'
import { ruleFor } from '../team/access-rules'
import { isReadOnlySql } from '../team/audit'
import { atLeast, type Role } from '../team/roles'
import { CopilotError } from './copilot-error'
import type { LeftOut } from './read-scope'
import { MAX_ROWS, readRows } from './read-sql'
import { rowsForModel } from './safe-text'
import { type Change, getSettings, type Proposal } from './store'
import { LEFT_OUT, logMessagesWithoutValues } from './without-values'

export const WALKTHROUGHS = [
  'connect',
  'create-table',
  'add-sources',
  'create-knowledge-base',
  'create-agent',
  'create-orchestration',
  'create-workflow',
  'sql-query',
  'create-storage-bucket',
  'add-user',
  'create-rls-policy',
  'schema-visualizer',
  'database-functions',
  'database-triggers',
  'database-indexes',
  'database-roles',
  'enable-extension',
  'auth-providers',
  'realtime-inspector',
  'llm-provider-keys',
  'manage-compute',
] as const

export type ToolContext = {
  projectRef: string
  role: Role | null
  readRows: boolean
  /** Keeps a proposed change and shows it to the person */
  propose: (proposal: Proposal) => Promise<Change>
  /** Tells the person which columns were kept from the model */
  leftOut: (columns: LeftOut[]) => void
  /** Starts a walkthrough on the person's screen. False when one was started already. */
  guide: (id: string) => boolean
}

type Tool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** The dashboard address that gives the same, as [method, part after the project] */
  like: [string, (ref: string) => string]
  /** What the person sees while it runs */
  label: string
  only?: (context: Pick<ToolContext, 'readRows'>) => boolean
  run: (input: Record<string, unknown>, context: ToolContext) => Promise<unknown>
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

/** Schemas of Postgres, of Socket and of its services that nobody asks an assistant about */
const HIDDEN_SCHEMAS = `n.nspname !~ '^(pg_|_)' AND n.nspname NOT IN
  ('information_schema', 'vault', 'pgsodium', 'pgsodium_masks', 'graphql', 'graphql_public', 'net',
   'extensions', 'supabase_functions', 'supabase_migrations', 'storage_vectors', 'storage_catalog')`

async function look<T>(query: string, parameters?: unknown[]): Promise<T[]> {
  await assertReadOnlyAccess()
  const { data, error } = await executeProjectSql<T>({
    query,
    parameters,
    readOnly: true,
  })
  if (error) throw error
  return data
}

const LIST_TABLES = `
  SELECT n.nspname AS schema, c.relname AS name,
         CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'
                        WHEN 'f' THEN 'foreign table' ELSE 'table' END AS kind,
         c.reltuples::bigint AS about_rows, c.relrowsecurity AS row_level_security,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
         obj_description(c.oid, 'pg_class') AS comment
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND ${HIDDEN_SCHEMAS}
    AND ($1::text IS NULL OR n.nspname = $1)
  ORDER BY (n.nspname = 'public') DESC, n.nspname, c.relname LIMIT 300`

const DESCRIBE_TABLES = `
  SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS row_level_security,
    (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
              'nullable', NOT a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid),
              'comment', col_description(c.oid, a.attnum)) ORDER BY a.attnum)
     FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT json_agg(json_build_object('name', k.conname, 'rule', pg_get_constraintdef(k.oid)))
     FROM pg_constraint k WHERE k.conrelid = c.oid) AS constraints,
    (SELECT json_agg(pg_get_indexdef(i.indexrelid)) FROM pg_index i WHERE i.indrelid = c.oid) AS indexes,
    (SELECT json_agg(json_build_object('name', p.policyname, 'for', p.cmd, 'to', p.roles,
              'permissive', p.permissive, 'using', p.qual, 'with_check', p.with_check))
     FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies,
    -- What a trigger hands to its function stays out, since it can hold anything
    (SELECT json_agg(CASE WHEN t.tgnargs = 0 THEN pg_get_triggerdef(t.oid) ELSE
              regexp_replace(pg_get_triggerdef(t.oid), 'EXECUTE (FUNCTION|PROCEDURE) .*$', '')
                || format('EXECUTE FUNCTION %s(%s values, left out)', t.tgfoid::regproc, t.tgnargs) END)
     FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
    (SELECT json_agg(DISTINCT r.rolname || ': ' || g.privilege_type)
     FROM aclexplode(c.relacl) g JOIN pg_roles r ON r.oid = g.grantee
     WHERE r.rolname IN ('anon', 'authenticated')) AS api_rights
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${HIDDEN_SCHEMAS}
    AND n.nspname || '.' || c.relname = ANY (SELECT jsonb_array_elements_text($1::jsonb))
  LIMIT 12`

const OBJECTS: Record<string, string> = {
  functions: `
    SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
           pg_get_function_result(p.oid) AS returns, p.prosecdef AS security_definer,
           left(pg_get_functiondef(p.oid), 1500) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prokind IN ('f', 'p') AND n.nspname NOT IN ('auth', 'storage', 'realtime') AND ${HIDDEN_SCHEMAS}
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    ORDER BY 1, 2 LIMIT 60`,
  extensions: `
    SELECT e.extname AS name, e.extversion AS version, n.nspname AS schema
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1`,
  enums: `
    SELECT n.nspname AS schema, t.typname AS name, json_agg(v.enumlabel ORDER BY v.enumsortorder) AS values
    FROM pg_type t JOIN pg_enum v ON v.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${HIDDEN_SCHEMAS} GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 100`,
  buckets: `
    SELECT id, name, public, file_size_limit, allowed_mime_types FROM storage.buckets ORDER BY name LIMIT 100`,
  bucket_policies: `
    SELECT tablename AS on, policyname AS name, cmd AS for, roles AS to, qual AS using, with_check
    FROM pg_policies WHERE schemaname = 'storage' ORDER BY 1, 2 LIMIT 100`,
}

const text = (value: unknown, max = 200) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

const LOG_SERVICES = ['api', 'postgres', 'auth', 'storage', 'realtime'] as const

/** Statements after which something is gone, or open to more people than before */
const REMOVES =
  /\b(drop|truncate|delete\s+from|revoke|grant|disable\s+(row\s+level\s+security|trigger|rule)|no\s+force\s+row|security\s+definer|alter\s+(role|user))\b|\b(using|check)\s*\(\s*true\s*\)/i
/** An UPDATE of every row */
const updatesAll = (sql: string) =>
  sql.split(';').some((part) => /\bupdate\b[\s\S]*\bset\b/i.test(part) && !/\bwhere\b/i.test(part))

/** Texts, quoted names, bodies of functions, and comments, in the order they start */
const PIECES =
  /\be'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\w*)\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\//gi
const withoutComments = (sql: string) =>
  sql.replace(PIECES, (piece) => (/^(--|\/\*)/.test(piece) ? ' ' : piece))
/** Without texts and the bodies of functions, where a BEGIN is no transaction */
const withoutBodies = (sql: string) =>
  sql.replace(PIECES, (piece) => (piece.startsWith('"') ? piece : ' '))

export const removesSomething = (sql: string) =>
  REMOVES.test(withoutComments(sql)) || updatesAll(withoutBodies(sql))

/** Statements run as one transaction. These would end it halfway. */
const endsTransaction = (sql: string) =>
  withoutBodies(sql)
    .split(';')
    .some((part) =>
      /^\s*(begin|commit|end|rollback|abort|start\s+transaction|savepoint)\b/i.test(part)
    )

export const MAX_CHANGE_SQL = 20_000

export const TOOLS: readonly Tool[] = [
  {
    name: 'list_tables',
    description:
      'Tables and views of this project, with their size, whether row level security is on, and how many policies each has.',
    parameters: object({
      schema: { type: 'string', description: 'Only this schema' },
    }),
    like: ['GET', (ref) => `/api/platform/pg-meta/${ref}/tables`],
    label: 'Looking at your tables…',
    run: ({ schema }) => look(LIST_TABLES, [text(schema) ?? null]),
  },
  {
    name: 'describe_tables',
    description:
      'Columns, keys, indexes, policies, triggers and API rights of up to 12 tables. Use it before you write SQL for a table.',
    parameters: object(
      {
        tables: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 12,
          description: 'Names with their schema, like public.orders',
        },
      },
      ['tables']
    ),
    like: ['GET', (ref) => `/api/platform/pg-meta/${ref}/policies`],
    label: 'Reading columns and policies…',
    run: ({ tables }) => {
      const names = Array.isArray(tables) ? tables.filter((name) => typeof name === 'string') : []
      if (names.length === 0) {
        throw new CopilotError(400, 'refused', 'Send names of tables, like ["public.orders"].')
      }
      return look(DESCRIBE_TABLES, [
        JSON.stringify(
          names.slice(0, 12).map((name) => (name.includes('.') ? name : `public.${name}`))
        ),
      ])
    },
  },
  {
    name: 'list_objects',
    description:
      'Database functions, extensions, enums, storage buckets, or the policies of storage buckets.',
    parameters: object({ kind: { type: 'string', enum: Object.keys(OBJECTS) } }, ['kind']),
    like: ['GET', (ref) => `/api/platform/pg-meta/${ref}/functions`],
    label: 'Looking at your database…',
    run: ({ kind }) => {
      const query = Object.hasOwn(OBJECTS, String(kind)) ? OBJECTS[String(kind)] : undefined
      if (!query) throw new CopilotError(400, 'refused', 'There is no such kind.')
      return look(query)
    },
  },
  {
    name: 'read_logs',
    description:
      'The newest log lines of one service of this project, at most 60, without the values in them. Errors of SQL are in postgres, refused API requests in api, failed sign-ins in auth.',
    parameters: object(
      {
        service: { type: 'string', enum: [...LOG_SERVICES] },
        minutes: {
          type: 'integer',
          description: 'How far back, at most 10080. 60 if left out.',
        },
        containing: {
          type: 'string',
          description: 'Only lines with this text',
        },
      },
      ['service']
    ),
    like: ['GET', (ref) => `/api/platform/projects/${ref}/logs`],
    label: 'Reading the logs…',
    run: async ({ service, minutes, containing }, { projectRef }) => {
      if (!LOG_SERVICES.includes(service as (typeof LOG_SERVICES)[number])) {
        throw new CopilotError(400, 'refused', 'There is no such service.')
      }
      const back = Math.min(Math.max(Number(minutes) || 60, 1), 10_080)
      const to = new Date()
      const found = (await getDebuggingOperations({}).getLogs(projectRef, {
        service: service as (typeof LOG_SERVICES)[number],
        iso_timestamp_start: new Date(to.getTime() - back * 60_000).toISOString(),
        iso_timestamp_end: to.toISOString(),
      })) as { result?: Record<string, unknown>[] }
      const lines = found.result ?? []
      // Whether a search finds something tells of a value too, so it comes after they are out
      const messages = await logMessagesWithoutValues(
        lines.map((line) => String(line.event_message ?? ''))
      )
      const wanted = text(containing)?.toLowerCase()
      return lines
        .map((line, index) => ({
          time: line.timestamp,
          level: line.level,
          service: line.service,
          message: messages[index]?.slice(0, 400) ?? LEFT_OUT,
        }))
        .filter(({ message }) => !wanted || message.toLowerCase().includes(wanted))
        .slice(0, 60)
    },
  },
  {
    name: 'check_project',
    description:
      "The dashboard's own security and performance checks: tables without row level security, missing indexes and the like.",
    parameters: object({ kind: { type: 'string', enum: ['security', 'performance'] } }, ['kind']),
    like: ['GET', (ref) => `/api/platform/projects/${ref}/run-lints`],
    label: 'Checking your project…',
    run: async ({ kind }) => {
      const { data, error } = await getLints({
        exposedSchemas: DEFAULT_EXPOSED_SCHEMAS,
      })
      if (error) throw error
      const category = kind === 'performance' ? 'PERFORMANCE' : 'SECURITY'
      return data
        .filter((lint) => lint.categories.includes(category))
        .slice(0, 40)
        .map(({ title, level, detail }) => ({ title, level, detail }))
    },
  },
  {
    name: 'read_rows',
    description: `Runs one SELECT that can only read, and returns at most ${MAX_ROWS} rows. Name the columns: one that holds a secret by its name, or that an administrator keeps from you, cannot be read, compared or sorted by, and neither can a whole row with it. Views that read one and functions of the project are closed too. Prefer counts and sums over single rows of people.`,
    parameters: object({ sql: { type: 'string', description: 'One SELECT statement' } }, ['sql']),
    like: ['POST', (ref) => `/api/platform/pg-meta/${ref}/query`],
    label: 'Reading rows…',
    only: ({ readRows: allowed }) => allowed,
    run: async ({ sql }, { projectRef, readRows: allowed, leftOut }) => {
      if (!allowed)
        throw new CopilotError(403, 'refused', 'This project does not let you read rows.')
      const { rows, leftOut: columns } = await readRows(
        sql,
        (await getSettings(projectRef)).kept_columns
      )
      leftOut(columns)
      return {
        rows: rowsForModel(rows, MAX_ROWS),
        more: rows.length > MAX_ROWS,
        ...(columns.length > 0 && { left_out: columns }),
      }
    },
  },
  {
    name: 'propose_change',
    description:
      'Shows SQL to the person with a Run button. This is the only way to change anything: tables, policies, functions, rows. It does not run here. The person reads it and presses Run or Dismiss, and you see the result with their next message. Send statements that belong together in one proposal, in the order they must run; they run together or not at all.',
    parameters: object(
      {
        title: { type: 'string', description: 'What it does, in a few words' },
        explanation: {
          type: 'string',
          description:
            'What will be different afterwards, and what is lost, in one or two sentences',
        },
        sql: {
          type: 'string',
          description:
            'Complete PostgreSQL. No BEGIN or COMMIT. End a change of rows with RETURNING, so that the person sees which rows it was.',
        },
      },
      ['title', 'explanation', 'sql']
    ),
    like: ['POST', (ref) => `/api/platform/pg-meta/${ref}/query`],
    label: 'Writing a change for you…',
    run: async (input, { propose }) => {
      const title = text(input.title, 120)
      const sql = typeof input.sql === 'string' ? input.sql.trim() : ''
      if (!title || !sql) throw new CopilotError(400, 'refused', 'Send a title and the SQL.')
      if (sql.length > MAX_CHANGE_SQL) {
        throw new CopilotError(400, 'refused', 'This is too long for one proposal. Split it.')
      }
      if (endsTransaction(sql)) {
        throw new CopilotError(400, 'refused', 'Leave out BEGIN, COMMIT and ROLLBACK.')
      }
      await propose({
        title,
        explanation: text(input.explanation, 1000) ?? '',
        sql,
        removes: removesSomething(sql) && !isReadOnlySql(sql),
      })
      return {
        shown: true,
        ran: false,
        say: 'It is on the screen and waits for the person. Nothing has changed yet, so do not say that it has.',
      }
    },
  },
  {
    name: 'start_walkthrough',
    description:
      'Starts a guided tour that points at the right buttons on the screen. Use it when somebody asks how or where to do something themselves. One per answer.',
    parameters: object({ id: { type: 'string', enum: [...WALKTHROUGHS] } }, ['id']),
    like: ['GET', (ref) => `/api/platform/projects/${ref}`],
    label: 'Opening a walkthrough…',
    run: async ({ id }, { guide }) => {
      if (!WALKTHROUGHS.includes(id as (typeof WALKTHROUGHS)[number])) {
        throw new CopilotError(400, 'refused', 'There is no such walkthrough.')
      }
      return guide(String(id))
        ? { started: id }
        : {
            started: false,
            say: 'Another walkthrough was started in this answer. Offer this one next.',
          }
    },
  },
]

/** Whether somebody with this role gets the tool: the rule of the page that shows the same. */
export function mayUse(tool: Tool, role: Role | null, projectRef: string): boolean {
  const [method, address] = tool.like
  const need = ruleFor(method, address(projectRef))
  return !!need && need.scope === 'project' && atLeast(role, need.min)
}

export function toolsFor(context: Pick<ToolContext, 'role' | 'projectRef' | 'readRows'>): Tool[] {
  return TOOLS.filter(
    (tool) => mayUse(tool, context.role, context.projectRef) && (tool.only?.(context) ?? true)
  )
}

/** A tool as the model is told about it */
export const definitionOf = ({ name, description, parameters }: Tool) => ({
  type: 'function' as const,
  function: { name, description, parameters },
})

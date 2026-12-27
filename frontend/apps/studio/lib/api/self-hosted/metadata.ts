import crypto from 'crypto'
import { readFileSync } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

import {
  callProvisioner,
  ProvisionerError,
  remoteServerOf,
  defaultStack,
  hasOwnStack,
  type ProjectStack,
  provisionerConfigured,
  runWithDefaultStack,
  runWithProjectStack,
  stackOfProject,
} from './project-stack'
import { gatewayKeysByProject, legacyKeysEnabled } from './api-keys'
import { writeAuthAddress } from './custom-domains/auth-address'
import { removeDomainOf } from './custom-domains/store'
import { getIntegrationSecrets, setIntegrationSecrets } from './integrations/secrets'
import {
  createBackup,
  dropSafetyCopyIfDue,
  removeProjectBackups,
  runBackupIfDue,
  runPitrTickIfDue,
} from './backups'
import { organizationSlugProblem } from './organization-slug'
import { emitPlatformEvent } from './platform-webhooks/deliver'
import { organizationData, projectData } from './platform-webhooks/events'
import { removeEndpointsOf } from './platform-webhooks/store'
import { projectIdProblem, suggestProjectId } from './project-id'
import { refreshThirdPartyKeys } from './third-party-auth'
import { SettingsError } from './project-settings'
import { callCluster, ClusterError, clusterControlToken, relayToken } from './cluster'
import { copiesForGateway, removeCopiesOf, setCopiesRunning } from './copies'
import { executeQuery as executeProjectQuery, type QueryOptions } from './query'
import { executeProjectSql, prepareProjectRoleInBackground } from './project-role'
import { prepareDefaultProject, prepareReadOnlyAccessInBackground } from './read-only-access'
import {
  databaseMark,
  ensureServerKeys,
  jsonField,
  readSecret,
  recordIsGenuine,
  SERVER_KEYS_TABLE,
  signRecord,
  storeSecret,
} from './server-keys'
import { writeServiceFile } from './service-config'
import { PROJECT_ENDPOINT, PROJECT_ENDPOINT_PROTOCOL } from '@/lib/constants/api'
export { executeQuery } from './query'

// Socket's own tables live in the default database, whatever project a request is about.
// Everything in this file goes there. Code that means a project's data imports from './query'.
function executeQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeProjectQuery<T>(options))
}

export interface SocketOrganization {
  id: number
  name: string
  slug: string
  /** Slugs this organization had before. They keep leading to it. */
  previous_slugs?: string[]
  billing_email: string
  plan: {
    id: string
    name: string
  }
}

export interface SocketProject {
  id: number
  ref: string
  name: string
  organization_id: number
  cloud_provider: string
  status: string
  region: string
  inserted_at: string
  db_schema?: string
  jwt_secret?: string
  anon_key?: string
  service_role_key?: string
  /** 'stack': containers of its own. Empty: a schema in the default database (the old kind). */
  stack_kind?: string | null
  /** Set on the project row of a branch: the ref of the project it was branched from */
  branch_of?: string | null
  db_password?: string | null
  removed_at?: string | null
  /** The ID people see and may change. Empty: it is the same as `ref`, which never changes. */
  slug?: string | null
  /** The IDs this project had before. They keep leading to it. */
  previous_slugs?: string[] | null
  /** Which optional services are switched on. Null: never set (a project from before the switches). */
  services?: Record<string, boolean> | null
  /** The joined server the project's containers run on. Empty: this server. */
  server_id?: string | null
}

export interface SocketMember {
  id: number
  organization_id: number
  primary_email: string
  username: string
  role_id: number
  project_scoped_roles: string[]
  mfa_enabled: boolean
  gotrue_id: string
  created_at: string
}

export interface SocketInvitation {
  id: number
  organization_id: number
  invited_email: string
  role_id: number
  role_scoped_projects: string[]
  token: string
  invited_at: string
  expires_at: string
  status: string
}

// The database the tables were prepared in, see `databaseMark`
let initializedFor: string | null = null

/** executeQuery returns errors, so a step that must not fail silently uses this. */
async function executeOrThrow<T = unknown>(options: Parameters<typeof executeQuery>[0]) {
  const { data, error } = await executeQuery<T>(options)
  if (error) throw error
  return data
}

function base64url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input) : input
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * Signs a standard HS256 JWT using pure Node.js crypto.
 * Compatible with PostgREST, GoTrue, Kong, and Supabase client SDKs.
 */
export function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = { alg: 'HS256', typ: 'JWT' }
  const encodedHeader = base64url(JSON.stringify(header))
  const encodedPayload = base64url(JSON.stringify(payload))
  const dataToSign = `${encodedHeader}.${encodedPayload}`
  const signature = crypto.createHmac('sha256', secret).update(dataToSign).digest()
  return `${dataToSign}.${base64url(signature)}`
}

/**
 * Initializes the _socket_metadata schema and seed tables in PostgreSQL.
 */
export async function ensureMetadataSchema(): Promise<void> {
  const mark = databaseMark()
  if (initializedFor === mark) return

  const initSql = `
    ${SERVER_KEYS_TABLE}

    CREATE TABLE IF NOT EXISTS _socket_metadata.organizations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      billing_email TEXT DEFAULT 'admin@socket.dev',
      plan_id TEXT DEFAULT 'enterprise',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.projects (
      id SERIAL PRIMARY KEY,
      ref TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      organization_id INTEGER REFERENCES _socket_metadata.organizations(id) ON DELETE CASCADE,
      cloud_provider TEXT DEFAULT 'localhost',
      status TEXT DEFAULT 'ACTIVE_HEALTHY',
      region TEXT DEFAULT 'local',
      db_schema TEXT DEFAULT 'public',
      jwt_secret TEXT,
      anon_key TEXT,
      service_role_key TEXT,
      inserted_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.organization_members (
      id SERIAL PRIMARY KEY,
      organization_id INTEGER REFERENCES _socket_metadata.organizations(id) ON DELETE CASCADE,
      primary_email TEXT NOT NULL,
      username TEXT,
      role_id INTEGER DEFAULT 1,
      project_scoped_roles JSONB DEFAULT '[]'::jsonb,
      mfa_enabled BOOLEAN DEFAULT FALSE,
      gotrue_id TEXT DEFAULT '00000000-0000-0000-0000-000000000001',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(organization_id, primary_email)
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.organization_invitations (
      id SERIAL PRIMARY KEY,
      organization_id INTEGER REFERENCES _socket_metadata.organizations(id) ON DELETE CASCADE,
      invited_email TEXT NOT NULL,
      role_id INTEGER DEFAULT 3,
      role_scoped_projects JSONB DEFAULT '[]'::jsonb,
      token TEXT UNIQUE NOT NULL,
      invited_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '7 days'),
      status TEXT DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.project_auth_config (
      project_ref TEXT PRIMARY KEY,
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS db_schema TEXT DEFAULT 'public';
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS jwt_secret TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS anon_key TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS service_role_key TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS stack_kind TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS db_password TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS slug TEXT;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS previous_slugs TEXT[] NOT NULL DEFAULT '{}';
    CREATE UNIQUE INDEX IF NOT EXISTS projects_slug_key ON _socket_metadata.projects (slug) WHERE slug IS NOT NULL;
    ALTER TABLE _socket_metadata.organizations ADD COLUMN IF NOT EXISTS previous_slugs TEXT[] NOT NULL DEFAULT '{}';
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS services JSONB;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS service_secrets JSONB;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS services_note JSONB;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS server_id TEXT;

    INSERT INTO _socket_metadata.organizations (id, name, slug, billing_email, plan_id)
    VALUES (1, 'Socket Organization', 'default-org-slug', 'admin@socket.dev', 'enterprise')
    ON CONFLICT DO NOTHING;

    INSERT INTO _socket_metadata.projects (
      id, ref, name, organization_id, cloud_provider, status, region, db_schema
    )
    VALUES (1, 'default', 'Default Project', 1, 'localhost', 'ACTIVE_HEALTHY', 'local', 'public')
    ON CONFLICT (ref) DO NOTHING;

    UPDATE _socket_metadata.projects
    SET db_schema = 'public'
    WHERE ref = 'default' AND (db_schema IS NULL OR db_schema = '');

    INSERT INTO _socket_metadata.organization_members (
      organization_id, primary_email, username, role_id, mfa_enabled, gotrue_id
    )
    SELECT 1, 'admin@socket.dev', 'admin', 1, false, '00000000-0000-0000-0000-000000000001'
    WHERE NOT EXISTS (
      SELECT 1 FROM _socket_metadata.organization_members WHERE organization_id = 1
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.user_profiles (
      id SERIAL PRIMARY KEY,
      gotrue_id TEXT UNIQUE NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001',
      primary_email TEXT NOT NULL DEFAULT 'admin@socket.dev',
      username TEXT DEFAULT 'admin',
      first_name TEXT DEFAULT 'Socket',
      last_name TEXT DEFAULT 'Admin',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.personal_access_tokens (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      token_alias TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      scope TEXT DEFAULT 'all',
      expires_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      user_id TEXT DEFAULT '00000000-0000-0000-0000-000000000001'
    );

    -- Which projects a token may reach (NULL: all) and what it may do there. A token from
    -- before these columns has no permissions list and keeps the full access it was made with.
    ALTER TABLE _socket_metadata.personal_access_tokens ADD COLUMN IF NOT EXISTS project_refs TEXT[];
    ALTER TABLE _socket_metadata.personal_access_tokens ADD COLUMN IF NOT EXISTS permissions TEXT[];
    CREATE INDEX IF NOT EXISTS personal_access_tokens_token_hash_idx ON _socket_metadata.personal_access_tokens (token_hash);

    CREATE TABLE IF NOT EXISTS _socket_metadata.copilot_sessions (
      id TEXT PRIMARY KEY,
      project_ref TEXT NOT NULL DEFAULT 'default',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.copilot_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES _socket_metadata.copilot_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      guide_event JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.copilot_settings (
      project_ref TEXT PRIMARY KEY,
      warn_on_delete BOOLEAN DEFAULT TRUE,
      model TEXT DEFAULT 'auto',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO _socket_metadata.copilot_settings (project_ref, warn_on_delete)
    VALUES ('default', TRUE)
    ON CONFLICT (project_ref) DO NOTHING;

    INSERT INTO _socket_metadata.user_profiles (gotrue_id, primary_email, username, first_name, last_name)
    VALUES ('00000000-0000-0000-0000-000000000001', 'admin@socket.dev', 'admin', 'Socket', 'Admin')
    ON CONFLICT (gotrue_id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS _socket_metadata.branches (
      id TEXT PRIMARY KEY,
      project_ref TEXT NOT NULL,
      name TEXT NOT NULL,
      git_branch TEXT,
      is_default BOOLEAN DEFAULT FALSE,
      status TEXT DEFAULT 'ACTIVE_HEALTHY',
      preview_project_status TEXT DEFAULT 'ACTIVE_HEALTHY',
      db_schema TEXT DEFAULT 'public',
      persistent BOOLEAN DEFAULT TRUE,
      with_data BOOLEAN DEFAULT TRUE,
      subdomain TEXT,
      custom_domain TEXT,
      ssl_status TEXT DEFAULT 'active',
      api_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(project_ref, name)
    );

    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS subdomain TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS custom_domain TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS ssl_status TEXT DEFAULT 'active';
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS api_url TEXT;
    -- A branch made since has a stack of its own: kind 'stack', and stack_ref names its project row.
    -- Rows without a kind are the older branches, a schema in the project's database.
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS kind TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS stack_ref TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS signature TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS base_snapshot JSONB;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS status_detail TEXT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS merged_at TIMESTAMPTZ;
    ALTER TABLE _socket_metadata.projects ADD COLUMN IF NOT EXISTS branch_of TEXT;
    -- A branch made for a GitHub pull request: its number, and what was run on the branch
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS pr_number INT;
    ALTER TABLE _socket_metadata.branches ADD COLUMN IF NOT EXISTS pr_state JSONB;

    -- The repository whose pull requests get a branch each. The token is stored encrypted.
    CREATE TABLE IF NOT EXISTS _socket_metadata.branch_github (
      project_ref TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      token_enc TEXT,
      migrations_path TEXT NOT NULL DEFAULT 'supabase/migrations',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      report_status BOOLEAN NOT NULL DEFAULT TRUE,
      last_checked_at TIMESTAMPTZ,
      last_error TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE _socket_metadata.branch_github ADD COLUMN IF NOT EXISTS max_branches INT NOT NULL DEFAULT 3;
    -- Pull request number to the one commit a person said yes to (pull requests from forks)
    ALTER TABLE _socket_metadata.branch_github ADD COLUMN IF NOT EXISTS approvals JSONB;
    ALTER TABLE _socket_metadata.branch_github ADD COLUMN IF NOT EXISTS waiting JSONB;
    ALTER TABLE _socket_metadata.branch_github ADD COLUMN IF NOT EXISTS auto_run_own BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS _socket_metadata.branch_merges (
      id BIGSERIAL PRIMARY KEY,
      project_ref TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      steps JSONB,
      sql TEXT,
      backup_name TEXT,
      error TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      finished_at TIMESTAMPTZ
    );

    INSERT INTO _socket_metadata.branches (
      id, project_ref, name, git_branch, is_default, status, preview_project_status, db_schema
    )
    VALUES (
      'main', 'default', 'main', 'main', TRUE, 'MIGRATIONS_PASSED', 'ACTIVE_HEALTHY', 'public'
    )
    ON CONFLICT (project_ref, name) DO NOTHING;

    CREATE TABLE IF NOT EXISTS _socket_metadata.remote_storage_gateways (
      id SERIAL PRIMARY KEY,
      project_ref TEXT NOT NULL,
      name TEXT NOT NULL,
      endpoint_url TEXT NOT NULL,
      region TEXT DEFAULT 'us-east-1',
      access_key TEXT NOT NULL,
      secret_key TEXT NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.remote_mysql_servers (
      id SERIAL PRIMARY KEY,
      project_ref TEXT NOT NULL,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER DEFAULT 3306,
      database_name TEXT NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      foreign_schema TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      auto_sync_enabled BOOLEAN DEFAULT FALSE,
      sync_interval_mins INTEGER DEFAULT 60,
      last_synced_at TIMESTAMPTZ,
      sync_status TEXT DEFAULT 'idle',
      table_count INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS auto_sync_enabled BOOLEAN DEFAULT FALSE;
    ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS sync_interval_mins INTEGER DEFAULT 60;
    ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;
    ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS sync_status TEXT DEFAULT 'idle';
    ALTER TABLE _socket_metadata.remote_mysql_servers ADD COLUMN IF NOT EXISTS table_count INTEGER DEFAULT 0;


    CREATE TABLE IF NOT EXISTS _socket_metadata.compute_nodes (
      id SERIAL PRIMARY KEY,
      project_ref TEXT NOT NULL,
      node_id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      auth_token TEXT NOT NULL,
      role TEXT DEFAULT 'worker',
      cpu_cores INTEGER DEFAULT 1,
      cpu_usage_pct NUMERIC(5,2) DEFAULT 0,
      memory_total_mb INTEGER DEFAULT 1024,
      memory_used_mb INTEGER DEFAULT 256,
      disk_free_gb NUMERIC(6,2) DEFAULT 10,
      os_info TEXT,
      ip_address TEXT,
      status TEXT DEFAULT 'online',
      last_heartbeat TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS _socket_metadata.compute_tasks (
      id SERIAL PRIMARY KEY,
      task_id TEXT UNIQUE NOT NULL DEFAULT ('task_' || floor(random()*1000000)::text),
      project_ref TEXT NOT NULL,
      node_id TEXT DEFAULT 'any',
      title TEXT NOT NULL DEFAULT 'Compute Task',
      task_type TEXT NOT NULL DEFAULT 'bash_command',
      command TEXT,
      payload JSONB DEFAULT '{}'::jsonb,
      status TEXT DEFAULT 'pending',
      output TEXT,
      exit_code INTEGER,
      started_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    );

    -- Dashboard sessions that were signed out before they ran out (a fingerprint, not the session)
    CREATE TABLE IF NOT EXISTS _socket_metadata.dashboard_signed_out (
      fingerprint TEXT PRIMARY KEY,
      expires_at TIMESTAMPTZ NOT NULL
    );

    -- Where each server is, when set in the dashboard. 'main' is this server.
    CREATE TABLE IF NOT EXISTS _socket_metadata.server_locations (
      server_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      latitude DOUBLE PRECISION NOT NULL,
      longitude DOUBLE PRECISION NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS task_id TEXT;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS title TEXT;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS command TEXT;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS output TEXT;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS exit_code INTEGER;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;

    -- What a row allows is signed by Studio, see server-keys.ts
    ALTER TABLE _socket_metadata.personal_access_tokens ADD COLUMN IF NOT EXISTS signature TEXT;
    ALTER TABLE _socket_metadata.compute_nodes ADD COLUMN IF NOT EXISTS signature TEXT;
    ALTER TABLE _socket_metadata.compute_tasks ADD COLUMN IF NOT EXISTS signature TEXT;
    ALTER TABLE _socket_metadata.organization_invitations ADD COLUMN IF NOT EXISTS token_hash TEXT;
    CREATE INDEX IF NOT EXISTS organization_invitations_token_hash_idx
      ON _socket_metadata.organization_invitations (token_hash);

    SELECT setval(pg_get_serial_sequence('_socket_metadata.organizations', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.organizations;
    SELECT setval(pg_get_serial_sequence('_socket_metadata.projects', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.projects;
    SELECT setval(pg_get_serial_sequence('_socket_metadata.organization_members', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.organization_members;
    SELECT setval(pg_get_serial_sequence('_socket_metadata.organization_invitations', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.organization_invitations;
    SELECT setval(pg_get_serial_sequence('_socket_metadata.personal_access_tokens', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.personal_access_tokens;
    SELECT setval(pg_get_serial_sequence('_socket_metadata.user_profiles', 'id'), coalesce(max(id), 1)) FROM _socket_metadata.user_profiles;
    -- These tables hold access keys and passwords, only Studio may write to them
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA _socket_metadata FROM postgres, service_role, anon, authenticated;
    REVOKE ALL ON ALL TABLES IN SCHEMA _socket_metadata FROM postgres, service_role, anon, authenticated;
  `

  try {
    await executeOrThrow({ query: initSql })
    await ensureServerKeys()
    initializedFor = mark
  } catch (err) {
    console.error('Failed to initialize _socket_metadata schema:', err)
  }
}

// Every install starts with this slug, and bookmarks, invite links and scripts use it. It keeps
// pointing at the first organization after that organization gets a new slug.
export const DEFAULT_ORGANIZATION_SLUG = 'default-org-slug'
const DEFAULT_ORGANIZATION_ALIASES = [DEFAULT_ORGANIZATION_SLUG, 'default']
const DEFAULT_ORGANIZATION_ID = 1

/** SQL condition matching an organization by its slug, by a slug it had before or, for the first one, by its old default slug. */
const organizationSlugMatch = (column: string, parameter: string) =>
  `(${column}slug = ${parameter} OR ${parameter} = ANY(${column}previous_slugs) OR (${column}id = ${DEFAULT_ORGANIZATION_ID} AND ${parameter} IN ('${DEFAULT_ORGANIZATION_ALIASES.join("', '")}')))`

export class InvalidOrganizationSlugError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidOrganizationSlugError'
  }
}

export class OrganizationSlugTakenError extends Error {
  constructor(slug: string) {
    super(`The slug "${slug}" is already used by another organization`)
    this.name = 'OrganizationSlugTakenError'
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function generateRandomRef(name: string): string {
  const base = slugify(name) || 'project'
  const rand = Math.random().toString(36).substring(2, 8)
  return `${base}-${rand}`
}

export async function getSocketOrganizations(): Promise<SocketOrganization[]> {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<{
    id: number
    name: string
    slug: string
    previous_slugs?: string[] | null
    billing_email: string
    plan_id: string
  }>({
    query: `SELECT id, name, slug, previous_slugs, billing_email, plan_id FROM _socket_metadata.organizations ORDER BY id ASC`,
  })

  if (error || !data || data.length === 0) {
    return [
      {
        id: 1,
        name: 'Socket Organization',
        slug: 'default-org-slug',
        billing_email: 'admin@socket.dev',
        plan: { id: 'enterprise', name: 'Enterprise' },
      },
    ]
  }

  return data.map((org) => ({
    id: org.id,
    name: org.name,
    slug: org.slug,
    previous_slugs: org.previous_slugs ?? [],
    billing_email: org.billing_email || 'admin@socket.dev',
    plan: { id: org.plan_id || 'enterprise', name: 'Enterprise' },
  }))
}

export async function getSocketOrganizationBySlug(
  slug: string
): Promise<SocketOrganization | null> {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<{
    id: number
    name: string
    slug: string
    previous_slugs?: string[] | null
    billing_email: string
    plan_id: string
  }>({
    query: `SELECT id, name, slug, previous_slugs, billing_email, plan_id FROM _socket_metadata.organizations WHERE ${organizationSlugMatch('', '$1')} ORDER BY (slug = $1) DESC LIMIT 1`,
    parameters: [slug],
  })

  if (error || !data || data.length === 0) {
    if (DEFAULT_ORGANIZATION_ALIASES.includes(slug)) {
      return {
        id: 1,
        name: 'Socket Organization',
        slug: 'default-org-slug',
        billing_email: 'admin@socket.dev',
        plan: { id: 'enterprise', name: 'Enterprise' },
      }
    }
    return null
  }

  const org = data[0]
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    previous_slugs: org.previous_slugs ?? [],
    billing_email: org.billing_email || 'admin@socket.dev',
    plan: { id: org.plan_id || 'enterprise', name: 'Enterprise' },
  }
}

/** Whether an organization has this slug now, had it before, or answers to it as the first one. */
async function isOrganizationSlugTaken(slug: string): Promise<boolean> {
  const { data, error } = await executeQuery<{ id: number }>({
    query: `SELECT id FROM _socket_metadata.organizations WHERE ${organizationSlugMatch('', '$1')} LIMIT 1`,
    parameters: [slug],
  })
  if (error) throw new Error(error.message || 'Failed to check the organization slug')
  return DEFAULT_ORGANIZATION_ALIASES.includes(slug) || (data?.length ?? 0) > 0
}

export async function createSocketOrganization(
  input: string | { name: string; slug?: string }
): Promise<SocketOrganization> {
  await ensureMetadataSchema()

  const rawName = typeof input === 'string' ? input : input?.name
  const trimmedName = (rawName || '').trim()
  if (!trimmedName) {
    throw new Error('Organization name is required')
  }

  // A slug that was asked for is used as it is or refused. Without one, Socket makes one.
  const wantedSlug = typeof input === 'string' ? undefined : input?.slug?.trim()
  if (wantedSlug) {
    const problem = organizationSlugProblem(wantedSlug)
    if (problem) throw new InvalidOrganizationSlugError(problem)
    if (await isOrganizationSlugTaken(wantedSlug)) throw new OrganizationSlugTakenError(wantedSlug)
  }
  const slug = wantedSlug || `${slugify(trimmedName)}-${Math.random().toString(36).substring(2, 6)}`

  const { data, error } = await executeQuery<{
    id: number
    name: string
    slug: string
    previous_slugs?: string[] | null
    billing_email: string
    plan_id: string
  }>({
    query: `
      INSERT INTO _socket_metadata.organizations (name, slug, billing_email, plan_id)
      VALUES ($1, $2, 'admin@socket.dev', 'enterprise')
      RETURNING id, name, slug, previous_slugs, billing_email, plan_id
    `,
    parameters: [trimmedName, slug],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to create organization')
  }

  const row = data[0]

  // Automatically insert owner member into _socket_metadata.organization_members
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.organization_members (
        organization_id, primary_email, username, role_id, mfa_enabled, gotrue_id
      ) VALUES ($1, 'admin@socket.dev', 'admin', 1, false, '00000000-0000-0000-0000-000000000001')
      ON CONFLICT (organization_id, primary_email) DO NOTHING
    `,
    parameters: [row.id],
  })

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    previous_slugs: row.previous_slugs ?? [],
    billing_email: row.billing_email,
    plan: { id: row.plan_id || 'enterprise', name: 'Enterprise' },
  }
}

export async function updateSocketOrganization(
  slug: string,
  { name, billing_email, slug: newSlug }: { name?: string; billing_email?: string; slug?: string }
): Promise<SocketOrganization | null> {
  await ensureMetadataSchema()

  const nextSlug = newSlug?.trim()
  if (nextSlug !== undefined) {
    const problem = organizationSlugProblem(nextSlug)
    if (problem) throw new InvalidOrganizationSlugError(problem)

    const { data: taken, error: takenError } = await executeQuery<{
      id: number
      current: boolean
    }>({
      query: `
          SELECT o.id, o.id = (
            SELECT id FROM _socket_metadata.organizations
            WHERE ${organizationSlugMatch('', '$2')} ORDER BY (slug = $2) DESC LIMIT 1
          ) AS current
          FROM _socket_metadata.organizations o
          WHERE ${organizationSlugMatch('o.', '$1')}
        `,
      parameters: [nextSlug, slug],
    })
    if (takenError) throw new Error(takenError.message || 'Failed to update organization')
    if (taken?.some((organization) => !organization.current)) {
      throw new OrganizationSlugTakenError(nextSlug)
    }
  }

  const { data, error } = await executeQuery<{
    id: number
    name: string
    slug: string
    previous_slugs?: string[] | null
    billing_email: string
    plan_id: string
  }>({
    query: `
      UPDATE _socket_metadata.organizations
      SET name = COALESCE($1, name), billing_email = COALESCE($2, billing_email),
          -- The slug it had keeps leading here. Going back to an earlier one takes it off the list.
          previous_slugs = CASE
            WHEN $4::text IS NULL OR $4::text = slug THEN previous_slugs
            ELSE array_append(array_remove(array_remove(previous_slugs, $4::text), slug), slug)
          END,
          slug = COALESCE($4::text, slug)
      WHERE id = (
        SELECT id FROM _socket_metadata.organizations
        WHERE ${organizationSlugMatch('', '$3')} ORDER BY (slug = $3) DESC LIMIT 1
      )
      RETURNING id, name, slug, previous_slugs, billing_email, plan_id
    `,
    parameters: [name?.trim() || null, billing_email?.trim() || null, slug, nextSlug || null],
  })

  if (error) throw new Error(error.message || 'Failed to update organization')
  if (!data || data.length === 0) return null

  const org = data[0]
  await emitPlatformEvent({
    type: 'organization.updated',
    organizationIds: [org.id],
    data: { organization: organizationData(org) },
  })
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    previous_slugs: org.previous_slugs ?? [],
    billing_email: org.billing_email || 'admin@socket.dev',
    plan: { id: org.plan_id || 'enterprise', name: 'Enterprise' },
  }
}

export class DefaultProjectOrganizationError extends Error {
  constructor() {
    super(
      "This organization contains the default project, which is this server's main database, so it cannot be deleted. You can delete its other projects from their settings."
    )
    this.name = 'DefaultProjectOrganizationError'
  }
}

/**
 * Deletes an organization together with its projects and their isolated schemas.
 * Returns false when the organization does not exist.
 */
export async function deleteSocketOrganization(slug: string): Promise<boolean> {
  await ensureMetadataSchema()

  // Read the rows directly. The getters above substitute the default organization or project when a
  // query fails, which must never decide what gets deleted.
  const { data: orgs, error: orgError } = await executeQuery<{ id: number }>({
    query: `SELECT id FROM _socket_metadata.organizations WHERE ${organizationSlugMatch('', '$1')} ORDER BY (slug = $1) DESC LIMIT 1`,
    parameters: [slug],
  })
  if (orgError) throw new Error(orgError.message || 'Failed to load organization')
  if (!orgs || orgs.length === 0) return false

  const { data: projects, error: projectsError } = await executeQuery<{
    ref: string
  }>({
    query: `SELECT ref FROM _socket_metadata.projects WHERE organization_id = $1 ORDER BY id ASC`,
    parameters: [orgs[0].id],
  })
  if (projectsError || !projects) {
    throw new Error(projectsError?.message || 'Failed to load the projects of the organization')
  }
  if (projects.some((project) => project.ref === 'default')) {
    throw new DefaultProjectOrganizationError()
  }

  for (const project of projects) {
    await deleteSocketProject(project.ref)
  }

  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.organizations WHERE id = $1`,
    parameters: [orgs[0].id],
  })
  if (error) throw new Error(error.message || 'Failed to delete organization')
  // The number of a deleted organization can be given out again, and must not bring them along
  await removeEndpointsOf({ scope: 'organization', organizationId: orgs[0].id }).catch((failure) =>
    console.error('Could not remove the webhooks of a deleted organization:', failure)
  )

  return true
}

// ---------------------------------------------------------------------------
// The secrets in a project's row
// ---------------------------------------------------------------------------

export const PROJECT_SECRETS = [
  'jwt_secret',
  'anon_key',
  'service_role_key',
  'db_password',
] as const
type ProjectSecret = (typeof PROJECT_SECRETS)[number]

export const projectSecretPurpose = (ref: string, column: ProjectSecret) =>
  `project:${ref}:${column}`

const storeProjectSecret = (ref: string, column: ProjectSecret, value: string) =>
  storeSecret(value, projectSecretPurpose(ref, column))

/** The project exists, but its keys cannot be read. It must never be given new ones for that. */
export class ProjectKeysUnreadableError extends Error {
  constructor(ref: string) {
    super(
      `The keys of project ${ref} cannot be read, and its containers are not there to ask. Its data is untouched. If this database came from another server, set SOCKET_ENCRYPTION_KEY to the PG_META_CRYPTO_KEY of that server and restart Socket.`
    )
    this.name = 'ProjectKeysUnreadableError'
  }
}

const keysAskedAt = new Map<string, number>()

/**
 * The secrets of a project as its own containers run with them. This is how a row that cannot
 * be read is made good again, whatever happened to the database or to the key.
 */
async function secretsOfContainers(
  ref: string,
  server: string | null
): Promise<Record<ProjectSecret, string> | null> {
  if (!provisionerConfigured()) return null
  const asked = keysAskedAt.get(ref)
  if (asked && Date.now() - asked < 30_000) return null
  keysAskedAt.set(ref, Date.now())
  const found = await stackHelper<{ secrets: Record<string, string> | null }>(
    { ref, server_id: server },
    'GET',
    `/projects/${ref}/secrets`
  ).catch(() => null)
  const secrets = found?.secrets
  if (!secrets?.jwtSecret || !secrets.anonKey || !secrets.serviceKey || !secrets.dbPassword) {
    return null
  }
  return {
    jwt_secret: secrets.jwtSecret,
    anon_key: secrets.anonKey,
    service_role_key: secrets.serviceKey,
    db_password: secrets.dbPassword,
  }
}

/** A row as the database returned it, with its secrets opened. */
async function openProjectRow(
  row: SocketProject
): Promise<{ project: SocketProject; readable: boolean }> {
  const project = { ...row }
  if (row.ref === 'default') return { project, readable: true }
  let readable = true
  for (const column of PROJECT_SECRETS) {
    const stored = row[column]
    if (!stored) continue
    const secret = readSecret(stored, projectSecretPurpose(row.ref, column))
    if (!secret) readable = false
    project[column] = secret
  }
  if (readable || row.stack_kind !== 'stack') {
    if (!readable) {
      // A project of the old kind is a schema of the default database and uses its keys
      project.jwt_secret = process.env.AUTH_JWT_SECRET
      project.anon_key = process.env.SUPABASE_ANON_KEY
      project.service_role_key = process.env.SUPABASE_SERVICE_KEY
    }
    return { project, readable: true }
  }

  const secrets = await secretsOfContainers(row.ref, remoteServerOf(row))
  if (!secrets) return { project, readable: false }
  await executeQuery({
    query: `
      UPDATE _socket_metadata.projects
      SET jwt_secret = $2, anon_key = $3, service_role_key = $4, db_password = $5
      WHERE ref = $1 AND stack_kind = 'stack'
    `,
    parameters: [
      row.ref,
      ...PROJECT_SECRETS.map((column) => storeProjectSecret(row.ref, column, secrets[column])),
    ],
  })
  keysAskedAt.delete(row.ref)
  console.log(`The keys of project ${row.ref} were read from its containers and saved again`)
  return { project: { ...project, ...secrets }, readable: true }
}

/** Rows with their secrets opened. One that cannot be read stays in the list without them. */
async function openProjectRows(rows: SocketProject[]): Promise<SocketProject[]> {
  const opened = await Promise.all(rows.map(openProjectRow))
  return opened.map(({ project }) => project)
}

/**
 * The projects whose data is on a joined server, deleted ones included until their data
 * is gone: a server that still holds a project's data must not be removed.
 */
export async function projectsOnServer(
  serverId: string
): Promise<{ ref: string; name: string; removed_at: string | null }[]> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<{ ref: string; name: string; removed_at: string | null }>({
    query: `SELECT ref, name, removed_at FROM _socket_metadata.projects WHERE server_id = $1 ORDER BY name`,
    parameters: [serverId],
  })
  if (error) throw new Error(error.message || 'The project list could not be read')
  return data ?? []
}

export async function getSocketProjects(orgSlug?: string): Promise<SocketProject[]> {
  await ensureMetadataSchema()

  let sql = `
    SELECT p.id, p.ref, p.name, p.organization_id, p.cloud_provider, p.status, p.region, p.inserted_at,
           p.db_schema, p.jwt_secret, p.anon_key, p.service_role_key, p.stack_kind, p.db_password, p.removed_at, p.branch_of, p.slug, p.previous_slugs, p.services, p.server_id
    FROM _socket_metadata.projects p
  `
  const params: unknown[] = []

  if (orgSlug) {
    sql += `
      JOIN _socket_metadata.organizations o ON p.organization_id = o.id
      WHERE o.id = (
        SELECT id FROM _socket_metadata.organizations
        WHERE ${organizationSlugMatch('', '$1')} ORDER BY (slug = $1) DESC LIMIT 1
      )
    `
    params.push(orgSlug)
  }

  // The stack of a branch is reached through its project, never listed as a project itself
  sql += ` ${orgSlug ? 'AND' : 'WHERE'} p.removed_at IS NULL AND p.branch_of IS NULL ORDER BY p.id ASC`

  const { data, error } = await executeQuery<SocketProject>({
    query: sql,
    parameters: params.length > 0 ? params : undefined,
  })

  // Only the default organization owns the default project. Any other one can simply be empty.
  if (orgSlug) {
    const organization = await getSocketOrganizationBySlug(orgSlug)
    if (organization?.id !== DEFAULT_ORGANIZATION_ID) {
      if (error) throw new Error(error.message || 'Failed to list projects')
      return openProjectRows(data ?? [])
    }
  }

  if (error || !data || data.length === 0) {
    return [
      {
        id: 1,
        ref: 'default',
        name: process.env.DEFAULT_PROJECT_NAME || 'Default Project',
        organization_id: 1,
        cloud_provider: 'localhost',
        status: 'ACTIVE_HEALTHY',
        region: 'local',
        db_schema: 'public',
        anon_key: process.env.SUPABASE_ANON_KEY,
        service_role_key: process.env.SUPABASE_SERVICE_KEY,
        inserted_at: new Date().toISOString(),
      },
    ]
  }

  return openProjectRows(data)
}

export async function getSocketProjectByRef(
  ref: string,
  { includeRemoved = false }: { includeRemoved?: boolean } = {}
): Promise<SocketProject | null> {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<SocketProject>({
    query: `
      SELECT id, ref, name, organization_id, cloud_provider, status, region, inserted_at,
             db_schema, jwt_secret, anon_key, service_role_key, stack_kind, db_password, removed_at, branch_of, slug, previous_slugs, services, server_id
      FROM _socket_metadata.projects
      WHERE ref = $1 ${includeRemoved ? '' : 'AND removed_at IS NULL'}
    `,
    parameters: [ref],
  })

  if (error || !data || data.length === 0) {
    if (ref === 'default') {
      return {
        id: 1,
        ref: 'default',
        name: process.env.DEFAULT_PROJECT_NAME || 'Default Project',
        organization_id: 1,
        cloud_provider: 'localhost',
        status: 'ACTIVE_HEALTHY',
        region: 'local',
        db_schema: 'public',
        anon_key: process.env.SUPABASE_ANON_KEY,
        service_role_key: process.env.SUPABASE_SERVICE_KEY,
        jwt_secret: process.env.AUTH_JWT_SECRET,
        inserted_at: new Date().toISOString(),
      }
    }
    return null
  }

  const { project, readable } = await openProjectRow(data[0])
  if (!readable) throw new ProjectKeysUnreadableError(ref)

  // The default project is the stack itself, so its keys are the ones Kong, Auth and PostgREST were
  // started with. Never generate keys for it: the gateway would reject them. Rows written by older
  // versions can hold such generated keys, so the environment always wins.
  if (project.ref === 'default') {
    return {
      ...project,
      db_schema: project.db_schema || 'public',
      anon_key: process.env.SUPABASE_ANON_KEY,
      service_role_key: process.env.SUPABASE_SERVICE_KEY,
      jwt_secret: process.env.AUTH_JWT_SECRET,
    }
  }

  if (!project.jwt_secret || !project.anon_key || !project.service_role_key) {
    const jwtSecret = project.jwt_secret || crypto.randomBytes(32).toString('hex')
    const now = Math.floor(Date.now() / 1000)
    const tenYears = 10 * 365 * 24 * 60 * 60
    const anonKey =
      project.anon_key ||
      signHs256Jwt({ role: 'anon', iss: 'supabase', iat: now, exp: now + tenYears }, jwtSecret)
    const serviceRoleKey =
      project.service_role_key ||
      signHs256Jwt(
        {
          role: 'service_role',
          iss: 'supabase',
          iat: now,
          exp: now + tenYears,
        },
        jwtSecret
      )
    const dbSchema = project.db_schema || `project_${project.ref.replace(/[^a-zA-Z0-9_]/g, '_')}`

    await executeQuery({
      query: `
        UPDATE _socket_metadata.projects
        SET jwt_secret = $1, anon_key = $2, service_role_key = $3, db_schema = $4
        WHERE id = $5
      `,
      parameters: [
        storeProjectSecret(project.ref, 'jwt_secret', jwtSecret),
        storeProjectSecret(project.ref, 'anon_key', anonKey),
        storeProjectSecret(project.ref, 'service_role_key', serviceRoleKey),
        dbSchema,
        project.id,
      ],
    })

    project.jwt_secret = jwtSecret
    project.anon_key = anonKey
    project.service_role_key = serviceRoleKey
    project.db_schema = dbSchema
  }

  return project
}

// ---------------------------------------------------------------------------
// Project IDs
// ---------------------------------------------------------------------------

export class InvalidProjectIdError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidProjectIdError'
  }
}

export class ProjectIdTakenError extends Error {
  constructor(id: string) {
    super(`The project ID "${id}" is already used by another project, now or before`)
    this.name = 'ProjectIdTakenError'
  }
}

type ProjectIdRow = Pick<SocketProject, 'ref' | 'slug' | 'previous_slugs'>

/** The ID of a project as people see it, in the dashboard's address and in its API address. */
export const publicProjectId = (project: Pick<SocketProject, 'ref' | 'slug'>) =>
  project.slug || project.ref

/** Every other ID that leads to a project: the one it shows and the ones it had. */
export function projectAliases(project: ProjectIdRow): string[] {
  const previous = Array.isArray(project.previous_slugs) ? project.previous_slugs : []
  return [...new Set([project.slug, ...previous])].filter(
    (id): id is string => !!id && id !== project.ref
  )
}

/** A project as the dashboard gets it: `ref` is the ID people see. */
export function withPublicProjectId<T extends SocketProject>(project: T) {
  const { slug: _slug, previous_slugs: _previous, ...rest } = project
  return {
    ...rest,
    ref: publicProjectId(project),
    /** What containers, volumes and backups are named with. It never changes. */
    internal_ref: project.ref,
    /** Earlier IDs of this project, which still lead to it */
    previous_refs: projectAliases(project).filter((id) => id !== project.slug),
  }
}

const projectRefCache = new Map<string, { ref: string | null; at: number }>()

/**
 * The internal ID of the project an ID leads to: its current ID, one it had before, or the
 * internal ID itself. An ID nobody has comes back as it is.
 */
export async function resolveProjectRef(id: string): Promise<string> {
  if (!id || id === 'default') return id
  const cached = projectRefCache.get(id)
  // An ID never moves from one project to another, so a hit is good for a long time
  if (cached && Date.now() - cached.at < (cached.ref ? 60_000 : 5_000)) return cached.ref ?? id

  await ensureMetadataSchema()
  const { data, error } = await executeQuery<{ ref: string }>({
    query: `
      SELECT ref FROM _socket_metadata.projects
      WHERE ref = $1 OR slug = $1 OR $1 = ANY(previous_slugs)
      ORDER BY (ref = $1) DESC, (slug = $1) DESC
      LIMIT 1
    `,
    parameters: [id],
  })
  if (error) return id
  const ref = data?.[0]?.ref ?? null
  if (projectRefCache.size > 5000) projectRefCache.clear()
  projectRefCache.set(id, { ref, at: Date.now() })
  return ref ?? id
}

/** The ID people see for the project with this internal ID. */
export async function publicIdOfProjectRef(ref: string): Promise<string> {
  const { data } = await executeQuery<{ slug: string | null }>({
    query: `SELECT slug FROM _socket_metadata.projects WHERE ref = $1 LIMIT 1`,
    parameters: [ref],
  })
  return data?.[0]?.slug || ref
}

/** Whether another project has this ID, had it before, or is named so on the server. */
async function isProjectIdTaken(id: string, exceptRef?: string): Promise<boolean> {
  const { data, error } = await executeQuery<{ ref: string }>({
    query: `
      SELECT ref FROM _socket_metadata.projects
      WHERE (ref = $1 OR slug = $1 OR $1 = ANY(previous_slugs)) AND ref IS DISTINCT FROM $2::text
      LIMIT 1
    `,
    parameters: [id, exceptRef ?? null],
  })
  if (error) throw new Error(error.message || 'Failed to check the project ID')
  return !!data && data.length > 0
}

/** The ID a new project gets: the one asked for, or one made from its name. */
async function projectIdForNewProject(name: string, wanted?: string): Promise<string> {
  const asked = wanted?.trim()
  if (asked) {
    const problem = projectIdProblem(asked)
    if (problem) throw new InvalidProjectIdError(problem)
    if (await isProjectIdTaken(asked)) throw new ProjectIdTakenError(asked)
    return asked
  }
  const base = suggestProjectId(name) || 'project'
  if (!projectIdProblem(base) && !(await isProjectIdTaken(base))) return base
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `${base.slice(0, 33).replace(/-+$/, '')}-${crypto.randomBytes(3).toString('hex')}`
    if (!projectIdProblem(candidate) && !(await isProjectIdTaken(candidate))) return candidate
  }
  throw new Error('Could not find a free project ID. Give the project an ID yourself.')
}

function generateStackRef(): string {
  // Letters only: the ref is part of container names, volume names and gateway paths
  const letters = 'abcdefghijklmnopqrstuvwxyz'
  const bytes = crypto.randomBytes(20)
  const ref = Array.from(bytes, (byte) => letters[byte % letters.length]).join('')
  // Those are the names of read copies
  return ref.startsWith('copy') ? generateStackRef() : ref
}

function signProjectKey(role: 'anon' | 'service_role', ref: string, jwtSecret: string) {
  const now = Math.floor(Date.now() / 1000)
  return signHs256Jwt(
    { role, iss: 'socket', ref, iat: now, exp: now + 60 * 60 * 24 * 365 * 10 },
    jwtSecret
  )
}

const PROJECT_COLUMNS = `id, ref, name, organization_id, cloud_provider, status, region, inserted_at,
  db_schema, jwt_secret, anon_key, service_role_key, stack_kind, db_password, removed_at, branch_of, slug, previous_slugs, services, server_id`

/** Where the Auth service of a project reads the settings changed in Studio. */
export function projectAuthConfigDir(ref: string): string | undefined {
  const dir = process.env.AUTH_CONFIG_DIR
  if (!dir) return undefined
  return ref === 'default' ? dir : path.join(dir, 'projects', ref)
}

async function setProjectStatus(ref: string, status: string) {
  await executeQuery({
    query: `UPDATE _socket_metadata.projects SET status = $1 WHERE ref = $2 AND status IS DISTINCT FROM $1`,
    parameters: [status, ref],
  })
  stackCache.delete(ref)
}

/** What the project helper accepts (assertSecret in provisioner/spec.mjs). */
const isUsableDatabasePassword = (password: unknown): password is string =>
  typeof password === 'string' && /^[A-Za-z0-9._-]{16,}$/.test(password)

export class InvalidDatabasePasswordError extends SettingsError {
  constructor() {
    super(
      'The database password needs at least 16 characters, only letters, digits, ".", "_" and "-". The services of a project carry it in their connection address, where other characters break it.'
    )
  }
}

/**
 * Asks whoever runs a project's containers: the helper on this server, or the joined
 * server the project was placed on (through the cluster service and the link).
 */
async function stackHelper<T = any>(
  project: { ref: string; server_id?: string | null },
  method: 'GET' | 'POST' | 'DELETE',
  path: string
): Promise<T> {
  const server = remoteServerOf(project)
  if (!server) return callProvisioner<T>(method, path)
  // Starting or stopping a database can take minutes
  return callCluster<T>(method, `/servers/${server}${path}`, undefined, { timeoutMs: 310000 })
}

/**
 * The relay that stands in on this server for a project on a joined server, so that the
 * gateway, this dashboard and backups reach it under the project's usual names.
 */
export async function ensureRelay(ref: string, serverId: string) {
  const control = clusterControlToken()
  if (!control) throw new ClusterError(503, 'The service that links servers is not running.')
  await callProvisioner('POST', '/relays', { ref, serverId, token: relayToken(control, serverId, ref) })
}

const pushedAuthConfig = new Map<string, string>()

/** Hands a project's Auth settings to the joined server it runs on. Does nothing when unchanged. */
export async function pushRemoteAuthConfig(ref: string, serverId: string): Promise<void> {
  const dir = projectAuthConfigDir(ref)
  if (!dir) return
  // One file there, in the order that the Auth service reads the two files here
  const parts = await Promise.all(
    ['40-address.env', '50-studio.env'].map((name) =>
      fs.readFile(path.join(dir, name), 'utf8').catch(() => '')
    )
  )
  const content = parts.filter(Boolean).join('\n')
  if (!content) return
  const mark = `${serverId}:${crypto.createHash('sha256').update(content).digest('hex')}`
  if (pushedAuthConfig.get(ref) === mark) return
  await callCluster('POST', `/servers/${serverId}/projects/${ref}/auth-config`, { content })
  pushedAuthConfig.set(ref, mark)
}

/**
 * Creates a project with a stack of its own: database, Auth, Data API and storage.
 * Returns as soon as the containers are being started; the status turns to
 * ACTIVE_HEALTHY when they answer (see `syncProjectStacks`).
 */
export async function createSocketProject({
  name,
  organizationSlug,
  organizationId,
  dbMemoryMb,
  branchOf,
  slug,
  dbPassword = crypto.randomBytes(24).toString('hex'),
  region = 'local',
  serverId,
}: {
  name: string
  organizationSlug?: string
  organizationId?: number
  dbMemoryMb?: number
  /** Makes the stack of a branch: the ref of the project it is branched from */
  branchOf?: string
  /** The project ID to give it. Left out: one is made from the name. */
  slug?: string
  /** The database password. Left out: a random one. It ends up in addresses, see the check. */
  dbPassword?: string
  /** A label only: a project on a joined server shows the place of that server */
  region?: string
  /** A joined server to run the project on. Empty or 'main': this server. */
  serverId?: string | null
}): Promise<SocketProject> {
  await ensureMetadataSchema()

  const trimmedName = name.trim()
  if (!trimmedName) throw new Error('A project needs a name')
  if (!isUsableDatabasePassword(dbPassword)) throw new InvalidDatabasePasswordError()

  let orgId = organizationId ?? 1
  if (organizationSlug) {
    const { data: orgData } = await executeQuery<{ id: number }>({
      query: `SELECT id FROM _socket_metadata.organizations WHERE ${organizationSlugMatch('', '$1')} ORDER BY (slug = $1) DESC LIMIT 1`,
      parameters: [organizationSlug],
    })
    if (orgData && orgData.length > 0) {
      orgId = orgData[0].id
    }
  }

  // A branch is reached by its internal ID: it must not take an ID a project could want
  const projectSlug = branchOf ? null : await projectIdForNewProject(trimmedName, slug)

  const ref = generateStackRef()
  const jwtSecret = crypto.randomBytes(32).toString('hex')
  const anonKey = signProjectKey('anon', ref, jwtSecret)
  const serviceRoleKey = signProjectKey('service_role', ref, jwtSecret)

  // The Auth service watches this folder, so it has to exist before the service starts
  const authDir = projectAuthConfigDir(ref)
  if (authDir) {
    await fs.mkdir(authDir, { recursive: true })
    await writeAuthAddress(ref, null)
  }

  // A new project starts with the services that cost next to nothing, where this server
  // has them. The heavy one, AI, waits for its switch.
  const server = remoteServerOf({ server_id: serverId })
  // Not on a joined server: these services are on the main one
  const offered = server ? [] : await listOfferedServices().catch(() => [])
  const services = Object.fromEntries(
    offered.map((service) => [
      service.name,
      service.available && service.memoryMb <= LIGHT_SERVICE_MB,
    ])
  )

  const request = {
    ref,
    apiExternalUrl: defaultStack().publicUrl,
    dbMemoryMb,
    secrets: { jwtSecret, anonKey, serviceKey: serviceRoleKey, dbPassword },
    // An older helper does not know services and ignores them; the next sync sets them
    ...(offered.length ? { services } : {}),
  }
  // Ask the helper first: when it refuses, no project is listed that does not exist
  if (server) {
    const target = await callCluster<{ state: string; name: string; location: string }>(
      'GET',
      `/servers/${server}`
    )
    if (target.state !== 'connected') {
      throw new ClusterError(409, `${target.name} is not connected right now, so a project cannot be started on it.`)
    }
    region = target.location || target.name
    // This server works out what the containers are; the joined server checks and runs them
    const plan = await callProvisioner('POST', '/projects/plan', request)
    await callCluster('POST', `/servers/${server}/projects`, plan, { timeoutMs: 60000 })
    await ensureRelay(ref, server).catch(async (error) => {
      await callCluster('DELETE', `/servers/${server}/projects/${ref}?data=delete`).catch(() => {})
      throw error
    })
  } else {
    await callProvisioner('POST', '/projects', request)
  }

  const { data, error } = await executeQuery<SocketProject>({
    query: `
      INSERT INTO _socket_metadata.projects (
        ref, name, organization_id, cloud_provider, status, region,
        db_schema, jwt_secret, anon_key, service_role_key, stack_kind, db_password, branch_of, slug, services, server_id
      )
      VALUES ($1, $2, $3, 'localhost', 'COMING_UP', $11, 'public', $4, $5, $6, 'stack', $7, $8, $9, $10::jsonb, $12)
      RETURNING ${PROJECT_COLUMNS}
    `,
    parameters: [
      ref,
      trimmedName,
      orgId,
      storeProjectSecret(ref, 'jwt_secret', jwtSecret),
      storeProjectSecret(ref, 'anon_key', anonKey),
      storeProjectSecret(ref, 'service_role_key', serviceRoleKey),
      storeProjectSecret(ref, 'db_password', dbPassword),
      branchOf ?? null,
      projectSlug,
      offered.length ? JSON.stringify(services) : null,
      region,
      server,
    ],
  })

  if (error || !data || data.length === 0) {
    await stackHelper({ ref, server_id: server }, 'DELETE', `/projects/${ref}?data=delete`).catch(() => {})
    if (server) await callProvisioner('DELETE', `/relays/${ref}`).catch(() => {})
    if (/projects_slug_key/.test(error?.message ?? ''))
      throw new ProjectIdTakenError(projectSlug ?? '')
    throw new Error(error?.message || 'Failed to create project')
  }

  projectRefCache.clear()
  await emitProjectEvent('project.created', data[0])
  return {
    ...data[0],
    jwt_secret: jwtSecret,
    anon_key: anonKey,
    service_role_key: serviceRoleKey,
    db_password: dbPassword,
  }
}

/** Tells the webhooks of the project and of its organization that something happened to it. */
async function emitProjectEvent(
  type: 'project.created' | 'project.updated' | 'project.deleted' | 'project.paused' | 'project.resumed',
  project: SocketProject,
  status = project.status
) {
  await emitPlatformEvent({
    type,
    projectRef: project.ref,
    organizationIds: [project.organization_id],
    data: { project: projectData({ ...project, status }) },
  })
}

/** A deleted project gives its domain back, so that another one can have it. */
const releaseDomain = (ref: string) =>
  removeDomainOf(ref).catch((error) =>
    console.error(`Could not release the domain of project ${ref}:`, error)
  )

/** Removes the webhooks of a project whose data is gone for good. */
const removeProjectEndpoints = (ref: string) =>
  removeEndpointsOf({ scope: 'project', projectRef: ref }).catch((error) =>
    console.error(`Could not remove the webhooks of project ${ref}:`, error)
  )

// ---------------------------------------------------------------------------
// Project stacks
// ---------------------------------------------------------------------------

/** The project of the request was deleted. Its data is kept for a while, but nothing reads it. */
export class ProjectRemovedError extends Error {
  constructor() {
    super('Project not found')
  }
}

const stackCache = new Map<string, { stack: ProjectStack; paused: boolean; at: number }>()

/** The stack a project's requests go to. Projects of the old kind use the default stack. */
export async function getProjectStack(ref: string | undefined): Promise<ProjectStack> {
  if (!ref || ref === 'default') return defaultStack()
  const cached = stackCache.get(ref)
  if (cached && Date.now() - cached.at < 15_000) return cached.stack

  const project = await getSocketProjectByRef(ref, {
    includeRemoved: true,
  }).catch((error) => {
    // Answering from the default project instead would show the wrong data
    if (error instanceof ProjectKeysUnreadableError) throw error
    return null
  })
  // A deleted project must never fall back to the default stack and show its data
  if (project?.removed_at) throw new ProjectRemovedError()
  const stack = project ? stackOfProject(project) : defaultStack()
  const paused =
    stack.kind === 'stack' && (project?.status === 'INACTIVE' || project?.status === 'PAUSING')
  stackCache.set(ref, { stack, paused, at: Date.now() })
  return stack
}

/**
 * Whether the stack of a project is stopped, as `getProjectStack` last saw it. Requests for
 * its data are answered with this fact, instead of failing on a database that is not there.
 */
export function isProjectStackPaused(ref: string): boolean {
  return stackCache.get(ref)?.paused ?? false
}

type HelperJob = { state: 'running' | 'done' | 'failed'; step: string; error?: string }

type HelperStatus = {
  containers: Record<string, { state: string; health: string | null } | null>
  job: HelperJob | null
  /** Missing from a helper older than the service switches */
  services?: Record<string, { state: string; available: boolean }>
  serviceJob?: HelperJob | null
  /** The version of each of the project's own containers, and the one the server would give it */
  versions?: Record<string, { current: string; wanted: string; outdated: boolean }>
  updateJob?: HelperJob | null
}

export function statusFromHelper(current: string, helper: HelperStatus): string {
  const containers = Object.values(helper.containers)
  if (helper.job?.state === 'running') return 'COMING_UP'
  if (helper.job?.state === 'failed') return 'INIT_FAILED'
  if (containers.some((container) => !container)) {
    return current === 'COMING_UP' ? 'INIT_FAILED' : 'UNKNOWN'
  }
  if (
    containers.every((container) => container!.state === 'exited' || container!.state === 'created')
  ) {
    return 'INACTIVE'
  }
  const ready = containers.every(
    (container) => container!.state === 'running' && (container!.health ?? 'healthy') === 'healthy'
  )
  if (ready) return 'ACTIVE_HEALTHY'
  return current === 'COMING_UP' || current === 'RESTORING' ? current : 'UNKNOWN'
}

/** The stacks of the projects that run right now, for whatever measures each of them. */
export async function listRunningStacks(): Promise<ProjectStack[]> {
  const projects = await listStackProjects()
  return projects
    .filter((project) => !project.removed_at && project.status === 'ACTIVE_HEALTHY')
    .map((project) => stackOfProject(project))
}

async function listStackProjects(): Promise<SocketProject[]> {
  const { data } = await executeQuery<SocketProject>({
    query: `SELECT ${PROJECT_COLUMNS} FROM _socket_metadata.projects WHERE stack_kind = 'stack'`,
  })
  return (await openProjectRows(data ?? [])).filter(hasOwnStack)
}

/** Resolves when a new project's services answer, and rejects when they did not come up. */
export async function waitForProjectStack(ref: string, seconds = 600): Promise<void> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const state = await refreshSocketProjectStatus(ref)
    if (state?.status === 'ACTIVE_HEALTHY') return
    if (!state || state.status === 'INIT_FAILED') {
      throw new Error(state?.detail || 'The new project did not start')
    }
    if (Date.now() > deadline) throw new Error('The new project was not ready in time')
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}

let gatewayTurn: Promise<void> = Promise.resolve()

/**
 * Tells the gateway the routes and keys of every project stack, the API keys made in the
 * dashboard, and which projects turned their first two keys off. Cheap when nothing changed.
 */
function syncGateway(projects: SocketProject[]): Promise<void> {
  // One after the other, so that a list read earlier never replaces one read later
  const mine = gatewayTurn.then(() => sendToGateway(projects))
  gatewayTurn = mine.catch(() => {})
  return mine
}
async function sendToGateway(projects: SocketProject[]) {
  const keys = await gatewayKeysByProject()
  const defaults = keys.get('default') ?? { legacy: true, keys: [] }
  // Read by the gateway at its own start, before this helper call can reach it
  writeServiceFile('kong', {
    SOCKET_LEGACY_API_KEYS: defaults.legacy ? 'on' : 'off',
  })
  await callProvisioner('POST', '/gateway', {
    default: defaults,
    projects: projects
      .filter((project) => !project.removed_at)
      .map((project) => ({
        ref: project.ref,
        anonKey: project.anon_key,
        serviceKey: project.service_role_key,
        legacy: keys.get(project.ref)?.legacy ?? true,
        keys: keys.get(project.ref)?.keys ?? [],
        // The project ID and the ones before it: other addresses of the same services
        aliases: projectAliases(project),
        services: project.services ?? {},
      })),
    // Read copies answer under an address of their own, with the keys of their project
    copies: (await copiesForGateway()).filter(
      (copy) =>
        copy.of === 'default' ||
        projects.some((project) => project.ref === copy.of && !project.removed_at)
    ),
  })
}

/** After a key was made, deleted or turned off: the gateway learns it now, not a minute later. */
export async function syncGatewayKeys(): Promise<void> {
  if (!provisionerConfigured()) {
    throw new Error(
      'This server has no helper service, so the gateway cannot learn about API keys. Update docker-compose.yml to the current release.'
    )
  }
  await ensureMetadataSchema()
  await syncGateway(await listStackProjects())
}

/** The status of one project as it is now, for the pages that wait for a project to start. */
export async function refreshSocketProjectStatus(
  ref: string
): Promise<{ status: string; detail?: string } | null> {
  const project = await getSocketProjectByRef(ref)
  if (!project) return null
  if (!hasOwnStack(project) || project.removed_at) {
    return { status: project.status || 'ACTIVE_HEALTHY' }
  }

  const helper = await stackHelper<HelperStatus>(project, 'GET', `/projects/${ref}`)
  const status = statusFromHelper(project.status, helper)
  if (status !== project.status) {
    if (status === 'ACTIVE_HEALTHY') await syncGateway(await listStackProjects())
    await setProjectStatus(ref, status)
  }
  return { status, detail: helper.job?.error ?? helper.job?.step }
}

/** Removes a deleted project for good: its volumes, its row, its settings and its backups. */
async function purgeRemovedProject(project: SocketProject): Promise<boolean> {
  const { ref } = project
  try {
    await stackHelper(project, 'DELETE', `/projects/${ref}?data=delete`)
  } catch (error) {
    if (remoteServerOf(project)) return false
    throw error
  }
  if (remoteServerOf(project)) await callProvisioner('DELETE', `/relays/${ref}?data=delete`)
  await executeQuery({
    query: `DELETE FROM _socket_metadata.projects WHERE ref = $1 AND removed_at IS NOT NULL`,
    parameters: [ref],
  })
  const authDir = projectAuthConfigDir(ref)
  if (authDir) await fs.rm(authDir, { recursive: true, force: true }).catch(() => {})
  await removeProjectBackups(ref).catch(() => {})
  await forgetIntegrations(ref).catch(() => {})
  await removeProjectEndpoints(ref)
  return true
}

/**
 * Deletes a project that Socket made a moment ago and could not finish. Nobody has put
 * anything into it, so it does not wait out the days that a deleted project is kept.
 */
export async function discardUnfinishedProject(ref: string): Promise<void> {
  const project = await getSocketProjectByRef(ref)
  if (!project || !hasOwnStack(project)) return
  await deleteSocketProject(ref)
  await purgeRemovedProject(project)
}

/**
 * Brings what Studio knows in line with what runs: project statuses, the gateway's routes
 * and keys, and the data of projects removed more than 7 days ago.
 */
export async function syncProjectStacks(): Promise<void> {
  if (!provisionerConfigured()) return
  await ensureMetadataSchema()
  const projects = await listStackProjects()

  // Routes first: a project is only reported ready once its API can be reached. Also
  // without project stacks: the default project's dashboard keys travel the same way.
  await syncGateway(projects)
  if (projects.length === 0) return

  for (const project of projects.filter((item) => !item.removed_at)) {
    const server = remoteServerOf(project)
    try {
      if (server) await ensureRelay(project.ref, server)
      const helper = await stackHelper<HelperStatus>(project, 'GET', `/projects/${project.ref}`)
      const status = statusFromHelper(project.status, helper)
      await setProjectStatus(project.ref, status)
      if (server && status === 'ACTIVE_HEALTHY') await pushRemoteAuthConfig(project.ref, server)
    } catch (error) {
      // A joined server that is out of contact must not stop the other projects
      if (!server) throw error
      await setProjectStatus(project.ref, 'UNKNOWN')
    }
  }

  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  for (const project of projects) {
    if (project.removed_at && new Date(project.removed_at).getTime() < weekAgo) {
      // False: its server is out of contact, and the data is deleted when it is back
      if (!(await purgeRemovedProject(project))) continue
    }
  }
}

// ---------------------------------------------------------------------------
// Optional services of a project: Realtime, image resizing, AI
// ---------------------------------------------------------------------------

/** A service at or below this idle memory use is switched on without being asked for. */
const LIGHT_SERVICE_MB = 50

export type OfferedService = {
  name: string
  label: string
  description: string
  memoryMb: number
  available: boolean
  missing: string[]
}

export type ProjectServiceState = OfferedService & {
  enabled: boolean
  /** Why Socket left this service off by itself, when it did. Gone once a person sets the switch. */
  heldBack?: 'low_memory'
  /** 'running', 'starting', 'stopped', 'unhealthy' or 'off', as the helper sees it */
  state: string
}

export type ProjectServices = {
  ref: string
  /** false: the default project, or an older project that shares the default database */
  ownStack: boolean
  /** The project runs on a joined server, where these services cannot be switched on */
  onJoinedServer?: boolean
  services: ProjectServiceState[]
  job: HelperJob | null
  /** The parts of this project that run an older version than the server: db, auth, rest, storage */
  outdated: string[]
  /** Moving the project to the server's versions, while it runs and how it ended */
  updateJob: HelperJob | null
}

/** The services this server can give a project. Empty with a helper from before the switches. */
export async function listOfferedServices(): Promise<OfferedService[]> {
  try {
    const result = await callProvisioner<{ services: OfferedService[] }>('GET', '/services')
    return Array.isArray(result.services) ? result.services : []
  } catch (error) {
    if (error instanceof ProvisionerError && error.status === 404) return []
    throw error
  }
}

const serviceSecretPurpose = (ref: string, name: string) => `project-service:${ref}:${name}`

/** A key that is there but cannot be read must stop the caller: a new one would lock the data */
const openServiceSecrets = (ref: string, stored: Record<string, string> | null | undefined) =>
  Object.fromEntries(
    Object.entries(stored ?? {}).map(([name, sealed]) => {
      const secret = readSecret(sealed, serviceSecretPurpose(ref, name))
      if (secret === undefined) throw new ProjectKeysUnreadableError(ref)
      return [name, secret]
    })
  )

async function readServiceSecrets(ref: string): Promise<Record<string, string>> {
  const { data } = await executeQuery<{ service_secrets: Record<string, string> | null }>({
    query: `SELECT service_secrets FROM _socket_metadata.projects WHERE ref = $1`,
    parameters: [ref],
  })
  return openServiceSecrets(ref, data?.[0]?.service_secrets)
}

/** A copy of a project reads what the services of the first one stored, so it needs their keys */
export async function copyServiceSecrets(from: string, to: string): Promise<void> {
  const secrets = { ...(await readServiceSecrets(from)), ...(await readServiceSecrets(to)) }
  if (Object.keys(secrets).length === 0) return
  const sealed = Object.fromEntries(
    Object.entries(secrets).map(([name, value]) => [
      name,
      storeSecret(value, serviceSecretPurpose(to, name)),
    ])
  )
  const { error } = await executeQuery({
    query: `UPDATE _socket_metadata.projects SET service_secrets = $2::jsonb WHERE ref = $1`,
    parameters: [to, JSON.stringify(sealed)],
  })
  if (error) throw error
}

/** The public key in a project's row, for a query that reads the row itself */
export const openAnonKey = (ref: string, stored: string | null | undefined) =>
  stored ? readSecret(stored, projectSecretPurpose(ref, 'anon_key')) : undefined

/**
 * The secrets the services of a project need beside the project's own, made the first time
 * a service is switched on and kept from then on: switching a service off and on again must
 * find what it stored readable.
 */
async function serviceSecretsFor(
  ref: string,
  services: Record<string, boolean>
): Promise<Record<string, string>> {
  const secrets = await readServiceSecrets(ref)
  if (services.ai && !secrets.aiEncryptionKey) {
    // The AI service locks saved provider keys with this: 32 random bytes, URL-safe base64
    const made = crypto.randomBytes(32).toString('base64url') + '='
    // Stored before the service starts, and never replaced by a second writer
    const { data, error } = await executeQuery<{ service_secrets: Record<string, string> }>({
      query: `
        UPDATE _socket_metadata.projects
        SET service_secrets = jsonb_build_object('aiEncryptionKey', $2::text) || COALESCE(service_secrets, '{}'::jsonb)
        WHERE ref = $1
        RETURNING service_secrets`,
      parameters: [ref, storeSecret(made, serviceSecretPurpose(ref, 'aiEncryptionKey'))],
    })
    if (error || !data?.[0]) throw new Error('The key of the AI service could not be saved')
    return openServiceSecrets(ref, data[0].service_secrets)
  }
  return secrets
}

function helperInput(project: SocketProject, services: Record<string, boolean>) {
  return {
    apiExternalUrl: defaultStack().publicUrl,
    secrets: {
      jwtSecret: project.jwt_secret,
      anonKey: project.anon_key,
      serviceKey: project.service_role_key,
      dbPassword: project.db_password,
    },
    services,
  }
}

async function saveServiceSwitches(
  ref: string,
  services: Record<string, boolean>,
  notes: Record<string, string> = {}
) {
  const { error } = await executeQuery({
    query: `UPDATE _socket_metadata.projects SET services = $2::jsonb, services_note = $3::jsonb WHERE ref = $1`,
    parameters: [ref, JSON.stringify(services), JSON.stringify(notes)],
  })
  if (error) throw new Error(error.message || 'The switches could not be saved')
  stackCache.delete(ref)
}

async function readServiceNotes(ref: string): Promise<Record<string, string>> {
  const { data } = await executeQuery<{ services_note: Record<string, string> | null }>({
    query: `SELECT services_note FROM _socket_metadata.projects WHERE ref = $1`,
    parameters: [ref],
  })
  return data?.[0]?.services_note ?? {}
}

/** The helper of this server would start the containers of a project on another one here. */
function assertOnThisServer(project: SocketProject) {
  if (!remoteServerOf(project)) return
  throw new ProvisionerError(
    409,
    'This project runs on another server. Its services can be changed only for projects on the main server.'
  )
}

/** The switches of a project with what actually runs. */
export async function getSocketProjectServices(ref: string): Promise<ProjectServices> {
  const project = await getSocketProjectByRef(ref)
  if (!project) throw new Error('Project not found')
  const offered = await listOfferedServices()
  if (!hasOwnStack(project)) {
    // The default project's services are part of the server itself and always run
    return {
      ref,
      ownStack: false,
      services: offered.map((service) => ({
        ...service,
        enabled: service.available,
        state: service.available ? 'running' : 'off',
      })),
      job: null,
      outdated: [],
      updateJob: null,
    }
  }
  if (remoteServerOf(project)) {
    return {
      ref,
      ownStack: true,
      onJoinedServer: true,
      services: offered.map((service) => ({ ...service, enabled: false, available: false, state: 'off' })),
      job: null,
      outdated: [],
      updateJob: null,
    }
  }
  const helper = await callProvisioner<HelperStatus>('GET', `/projects/${ref}`)
  const notes = await readServiceNotes(ref)
  return {
    ref,
    ownStack: true,
    services: offered.map((service) => ({
      ...service,
      enabled: project.services?.[service.name] === true,
      ...(project.services?.[service.name] !== true && notes[service.name] === 'low_memory'
        ? { heldBack: 'low_memory' as const }
        : {}),
      state: helper.services?.[service.name]?.state ?? 'off',
    })),
    job: helper.serviceJob ?? null,
    outdated: outdatedParts(helper),
    updateJob: helper.updateJob ?? null,
  }
}

const outdatedParts = (helper: HelperStatus) =>
  Object.entries(helper.versions ?? {})
    .filter(([, version]) => version.outdated)
    .map(([role]) => role)

/**
 * Moves a project's own containers to the versions and settings of the installed release.
 * Its database is backed up first; without a backup nothing is changed. Returns once the
 * helper has started; `getSocketProjectServices` shows how far it is.
 */
export async function updateSocketProjectStack(ref: string): Promise<ProjectServices> {
  const project = await getSocketProjectByRef(ref)
  if (!project) throw new Error('Project not found')
  if (!hasOwnStack(project)) {
    throw new ProvisionerError(
      400,
      'This project is part of the server itself and is updated together with Socket'
    )
  }
  assertOnThisServer(project)
  const services = project.services ?? {}
  try {
    await runWithProjectStack(stackOfProject(project), () => createBackup('manual'))
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    throw new ProvisionerError(
      409,
      `Nothing was changed, because the backup before the update could not be made: ${reason}`
    )
  }
  await callProvisioner('POST', `/projects/${ref}/update`, {
    ...helperInput(project, services),
    serviceSecrets: await serviceSecretsFor(ref, services),
  })
  return getSocketProjectServices(ref)
}

/**
 * Switches services of a project on or off. Returns once the helper has started on it;
 * `getSocketProjectServices` shows how far it is.
 */
export async function setSocketProjectServices(
  ref: string,
  changes: Record<string, boolean>
): Promise<ProjectServices> {
  const project = await getSocketProjectByRef(ref)
  if (!project) throw new Error('Project not found')
  if (!hasOwnStack(project)) {
    throw new ProvisionerError(
      400,
      'The services of this project are part of the server itself and cannot be switched here'
    )
  }
  assertOnThisServer(project)
  const offered = await listOfferedServices()
  if (!offered.length) {
    throw new ProvisionerError(
      503,
      'This server cannot switch services per project yet. Update Socket to the current release.'
    )
  }
  const services: Record<string, boolean> = {}
  for (const service of offered) services[service.name] = project.services?.[service.name] === true
  for (const [name, enabled] of Object.entries(changes)) {
    const service = offered.find((item) => item.name === name)
    if (!service) throw new ProvisionerError(400, `There is no service named "${name}"`)
    if (typeof enabled !== 'boolean') {
      throw new ProvisionerError(400, `"${name}" must be true or false`)
    }
    if (enabled && name === 'ai' && !(await legacyKeysEnabled(ref))) {
      throw new ProvisionerError(
        409,
        "The AI service needs the project's first service key, and that key is turned off. Turn it on under Settings > API Keys first."
      )
    }
    if (enabled && !service.available) {
      throw new ProvisionerError(
        409,
        `${service.label} is not available on this server: its compose file has no ${service.missing.join(', ')} service`
      )
    }
    services[name] = enabled
  }

  await callProvisioner('POST', `/projects/${ref}/services`, {
    ...helperInput(project, services),
    serviceSecrets: await serviceSecretsFor(ref, services),
  })
  // A switch a person has set no longer carries Socket's own reason for leaving it off
  const notes = await readServiceNotes(ref)
  for (const name of Object.keys(changes)) delete notes[name]
  await saveServiceSwitches(ref, services, notes)
  // The routes of a service are added now. Until it answers, they answer "not ready".
  await syncGateway(await listStackProjects()).catch(() => {})
  return getSocketProjectServices(ref)
}

/** The keys of other services that were kept for a project, and what was set up with them. */
async function forgetIntegrations(ref: string) {
  if (getIntegrationSecrets(ref, 'stripe')) {
    const { forgetStripe } = await import('./integrations/stripe')
    await forgetStripe(ref)
  }
  if (getIntegrationSecrets(ref, 'vercel')) setIntegrationSecrets(ref, 'vercel', undefined)
}

/**
 * Scheduled backups of every running project with a stack of its own, one after the other.
 * A project that fails does not stop the others; its Backups page shows the reason.
 */
export async function runProjectBackupsIfDue(): Promise<void> {
  if (!provisionerConfigured() || projectBackupsRunning.busy) return
  projectBackupsRunning.busy = true
  try {
    await ensureMetadataSchema()
    for (const project of await listStackProjects()) {
      if (project.removed_at || project.status !== 'ACTIVE_HEALTHY' || !hasOwnStack(project))
        continue
      // A branch is backed up when something is merged into it, not on a schedule
      if (project.branch_of) continue
      await runWithProjectStack(stackOfProject(project), async () => {
        await runBackupIfDue(new Date(), { wait: true })
        await dropSafetyCopyIfDue()
      }).catch((error) =>
        console.error(`Scheduled backup of project ${project.ref} failed:`, error)
      )
    }
  } finally {
    projectBackupsRunning.busy = false
  }
}

/** The same for the keys of third-party auth providers of every running project with its own stack. */
export async function refreshProjectThirdPartyKeys(): Promise<void> {
  if (!provisionerConfigured()) return
  await ensureMetadataSchema()
  for (const project of await listStackProjects()) {
    if (project.removed_at || project.status !== 'ACTIVE_HEALTHY' || !hasOwnStack(project)) continue
    await runWithProjectStack(stackOfProject(project), () => refreshThirdPartyKeys()).catch(
      (error) =>
        console.error(`Could not refresh the provider keys of project ${project.ref}:`, error)
    )
  }
}

/** Gets every running project ready for SQL of its owner, and of tokens and apps that may only read. */
export async function prepareProjectDatabases(): Promise<void> {
  await runWithDefaultStack(() => prepareProjectRoleInBackground('default')).catch((error) =>
    console.error('Could not prepare the default project:', error)
  )
  await prepareDefaultProject()
  if (!provisionerConfigured()) return
  await ensureMetadataSchema()
  for (const project of await listStackProjects()) {
    if (project.removed_at || project.status !== 'ACTIVE_HEALTHY') continue
    await runWithProjectStack(stackOfProject(project), async () => {
      await prepareProjectRoleInBackground(project.ref)
      await prepareReadOnlyAccessInBackground(project.ref)
    }).catch((error) => console.error(`Could not prepare project ${project.ref}:`, error))
  }
}

/** The scheduler ticks every minute, and a round of backups can take longer than that. */
const projectBackupsRunning = ((
  globalThis as unknown as { __socketProjectBackups?: { busy: boolean } }
).__socketProjectBackups ??= { busy: false })

export async function setSocketProjectRunning(ref: string, running: boolean): Promise<void> {
  const project = await getSocketProjectByRef(ref)
  if (!hasOwnStack(project)) {
    throw new Error('Only a project with a stack of its own can be paused or resumed')
  }
  await setProjectStatus(ref, running ? 'RESTORING' : 'PAUSING')
  try {
    await stackHelper(project!, 'POST', `/projects/${ref}/${running ? 'start' : 'stop'}`)
    await setCopiesRunning(ref, running).catch((error) =>
      console.error(`The read copies of project ${ref} were not reached:`, error)
    )
    await setProjectStatus(ref, running ? 'ACTIVE_HEALTHY' : 'INACTIVE')
    await emitProjectEvent(
      running ? 'project.resumed' : 'project.paused',
      project!,
      running ? 'ACTIVE_HEALTHY' : 'INACTIVE'
    )
  } catch (error) {
    await setProjectStatus(ref, 'UNKNOWN')
    throw error
  }
}

export async function updateSocketProject(
  ref: string,
  { name, slug }: { name?: string; slug?: string }
): Promise<SocketProject> {
  await ensureMetadataSchema()

  const nextName = name?.trim() || null
  if (slug === undefined) {
    const { data, error } = await executeQuery<SocketProject>({
      query: `
        UPDATE _socket_metadata.projects
        SET name = COALESCE($1, name)
        WHERE ref = $2
        RETURNING ${PROJECT_COLUMNS}
      `,
      parameters: [nextName, ref],
    })
    if (error || !data || data.length === 0) {
      throw new Error(error?.message || 'Failed to update project')
    }
    await emitProjectEvent('project.updated', data[0])
    return (await openProjectRow(data[0])).project
  }

  // Only the public ID changes. Containers, volumes, keys and backups are named with `ref`,
  // which stays, so nothing on the server moves. The ID it had keeps leading to the project.
  const wanted = slug.trim()
  // The internal ID is always a valid choice: it takes the project back to where it started
  const nextSlug = wanted === ref ? null : wanted
  if (nextSlug) {
    const problem = projectIdProblem(nextSlug)
    if (problem) throw new InvalidProjectIdError(problem)
  }

  const { data, error } = await executeQuery<SocketProject>({
    query: `
      UPDATE _socket_metadata.projects p
      SET name = COALESCE($1, p.name),
          slug = $3::text,
          previous_slugs = ARRAY(
            SELECT DISTINCT old FROM unnest(array_append(p.previous_slugs, p.slug)) AS old
            WHERE old IS NOT NULL AND old IS DISTINCT FROM $3::text
            ORDER BY old
          )
      WHERE p.ref = $2
        AND NOT EXISTS (
          SELECT 1 FROM _socket_metadata.projects o
          WHERE o.id <> p.id
            AND (o.ref = $3::text OR o.slug = $3::text OR $3::text = ANY(o.previous_slugs))
        )
      RETURNING ${PROJECT_COLUMNS}
    `,
    parameters: [nextName, ref, nextSlug],
  })

  if (error) {
    if (/projects_slug_key/.test(error.message ?? '')) throw new ProjectIdTakenError(wanted)
    throw new Error(error.message || 'Failed to update project')
  }
  if (!data || data.length === 0) {
    if (nextSlug && (await isProjectIdTaken(nextSlug, ref))) throw new ProjectIdTakenError(wanted)
    throw new Error('Failed to update project')
  }

  const { project } = await openProjectRow(data[0])
  stackCache.delete(ref)
  projectRefCache.clear()
  // The gateway learns the new address now. If that fails, the sync that runs every minute does it.
  if (hasOwnStack(project)) await syncProjectStacks().catch(() => {})
  await emitProjectEvent('project.updated', project)
  return project
}

export async function deleteSocketProject(ref: string): Promise<boolean> {
  if (ref === 'default') {
    throw new Error('The default project cannot be deleted.')
  }
  await ensureMetadataSchema()

  const project = await getSocketProjectByRef(ref)

  if (hasOwnStack(project)) {
    // Its read copies first: they hold nothing that its own data does not
    await removeCopiesOf(ref).catch((error) =>
      console.error(`The read copies of project ${ref} are removed later:`, error)
    )
    // The containers go now. The data stays for 7 days, so a mistake can be undone.
    await stackHelper(project!, 'DELETE', `/projects/${ref}`)
    // Its stand-in on this server has nothing to forward to any more
    if (remoteServerOf(project)) await callProvisioner('DELETE', `/relays/${ref}`).catch(() => {})
    const { error } = await executeQuery({
      query: `UPDATE _socket_metadata.projects SET removed_at = NOW(), status = 'REMOVED' WHERE ref = $1`,
      parameters: [ref],
    })
    if (error) throw new Error(error.message || 'Failed to delete project')
    stackCache.delete(ref)
    await releaseDomain(ref)
    await syncProjectStacks().catch(() => {})
    await emitProjectEvent('project.deleted', project!, 'REMOVED')
    return true
  }

  // A project of the old kind: a schema in the default database
  if (project?.db_schema && project.db_schema !== 'public') {
    const safeSchema = project.db_schema.replace(/[^a-zA-Z0-9_]/g, '')
    if (safeSchema.startsWith('project_')) {
      // Keep the project listed when this fails, otherwise its data is orphaned with no way to reach it
      const { error: dropError } = await executeQuery({
        query: `DROP SCHEMA IF EXISTS "${safeSchema}" CASCADE; NOTIFY pgrst, 'reload schema';`,
      })
      if (dropError) {
        throw new Error(`Failed to delete the data of project ${ref}: ${dropError.message}`)
      }
    }
  }

  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.projects WHERE ref = $1`,
    parameters: [ref],
  })

  if (error) {
    throw new Error(error.message || 'Failed to delete project')
  }
  if (project) await emitProjectEvent('project.deleted', project, 'REMOVED')
  await removeProjectEndpoints(ref)
  // Loaded here, because that file needs this one
  const { deleteRowsOf } = await import('./pipelines/store')
  await deleteRowsOf(ref).catch((cause) =>
    console.error('Could not delete the pipelines of project', ref, cause)
  )

  return true
}

export async function getSocketOrganizationMembers(slug: string): Promise<SocketMember[]> {
  await ensureMetadataSchema()

  const org = await getSocketOrganizationBySlug(slug)
  if (!org) return []

  const { data, error } = await executeQuery<SocketMember>({
    query: `
      SELECT id, organization_id, primary_email, username, role_id,
             coalesce(project_scoped_roles, '[]'::jsonb) as project_scoped_roles,
             mfa_enabled, gotrue_id, created_at
      FROM _socket_metadata.organization_members
      WHERE organization_id = $1
      ORDER BY id ASC
    `,
    parameters: [org.id],
  })

  if (error || !data) {
    console.error('Failed to query organization members:', error)
    return []
  }

  return data
}

type InvitationTerms = Pick<
  SocketInvitation,
  'organization_id' | 'invited_email' | 'role_id' | 'role_scoped_projects'
>

/** An invitation's token is sealed together with what the invitation gives. */
export const invitationPurpose = (row: InvitationTerms) =>
  `invitation:${JSON.stringify([row.organization_id, row.invited_email, row.role_id, row.role_scoped_projects ?? []])}`

export const hashInvitationToken = (token: string) =>
  crypto.createHash('sha256').update(token).digest('hex')

export async function getSocketOrganizationInvitations(slug: string): Promise<SocketInvitation[]> {
  await ensureMetadataSchema()

  const org = await getSocketOrganizationBySlug(slug)
  if (!org) return []

  const { data, error } = await executeQuery<SocketInvitation>({
    query: `
      SELECT id, organization_id, invited_email, role_id,
             coalesce(role_scoped_projects, '[]'::jsonb) as role_scoped_projects,
             token, invited_at, expires_at, status
      FROM _socket_metadata.organization_invitations
      WHERE organization_id = $1 AND status = 'pending' AND expires_at > NOW()
      ORDER BY id DESC
    `,
    parameters: [org.id],
  })

  if (error || !data) {
    console.error('Failed to query organization invitations:', error)
    return []
  }

  return data.flatMap((row) => {
    const token = readSecret(row.token, invitationPurpose(row))
    return token ? [{ ...row, token }] : []
  })
}

export async function createSocketOrganizationInvitation(
  slug: string,
  email: string,
  roleId: number,
  roleScopedProjects: string[] = []
): Promise<SocketInvitation> {
  await ensureMetadataSchema()

  const org = await getSocketOrganizationBySlug(slug)
  if (!org) {
    throw new Error('Organization not found')
  }

  const token = crypto.randomBytes(24).toString('hex')
  const cleanEmail = email.trim().toLowerCase()

  const { data, error } = await executeQuery<SocketInvitation>({
    query: `
      INSERT INTO _socket_metadata.organization_invitations (
        organization_id, invited_email, role_id, role_scoped_projects, token, token_hash
      )
      VALUES ($1, $2, $3, $4::jsonb, $5, $6)
      RETURNING id, organization_id, invited_email, role_id, role_scoped_projects, token, invited_at, expires_at, status
    `,
    parameters: [
      org.id,
      cleanEmail,
      roleId,
      JSON.stringify(roleScopedProjects),
      storeSecret(
        token,
        invitationPurpose({
          organization_id: org.id,
          invited_email: cleanEmail,
          role_id: roleId,
          role_scoped_projects: roleScopedProjects,
        })
      ),
      hashInvitationToken(token),
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to create invitation')
  }

  await emitPlatformEvent({
    type: 'organization.member_invited',
    organizationIds: [org.id],
    data: {
      organization: organizationData(org),
      member: { email: cleanEmail, role_id: Number(roleId) },
    },
  })
  return { ...data[0], token }
}

export async function deleteSocketOrganizationInvitation(id: number): Promise<boolean> {
  await ensureMetadataSchema()

  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.organization_invitations WHERE id = $1`,
    parameters: [id],
  })

  if (error) {
    throw new Error(error.message || 'Failed to delete invitation')
  }

  return true
}

export async function deleteSocketOrganizationMember(
  slug: string,
  gotrueIdOrId: string | number
): Promise<boolean> {
  await ensureMetadataSchema()

  const org = await getSocketOrganizationBySlug(slug)
  if (!org) {
    throw new Error('Organization not found')
  }

  const isNumeric = typeof gotrueIdOrId === 'number' || /^\d+$/.test(String(gotrueIdOrId))

  const { data: removed, error } = await executeQuery<{ primary_email: string; role_id: number }>({
    query: `${
      isNumeric
        ? `DELETE FROM _socket_metadata.organization_members WHERE organization_id = $1 AND id = $2`
        : `DELETE FROM _socket_metadata.organization_members WHERE organization_id = $1 AND (gotrue_id = $2 OR primary_email = $2)`
    } RETURNING primary_email, role_id`,
    parameters: [org.id, gotrueIdOrId],
  })

  if (error) {
    throw new Error(error.message || 'Failed to delete member')
  }
  for (const member of removed ?? []) {
    await emitPlatformEvent({
      type: 'organization.member_removed',
      organizationIds: [org.id],
      data: {
        organization: organizationData(org),
        member: { email: member.primary_email, role_id: Number(member.role_id) },
      },
    })
  }

  return true
}

export async function updateSocketOrganizationMemberRole(
  slug: string,
  gotrueIdOrId: string | number,
  roleId: number,
  projectScopedRoles?: string[]
): Promise<SocketMember> {
  await ensureMetadataSchema()

  const org = await getSocketOrganizationBySlug(slug)
  if (!org) {
    throw new Error('Organization not found')
  }

  const isNumeric = typeof gotrueIdOrId === 'number' || /^\d+$/.test(String(gotrueIdOrId))

  const { data, error } = await executeQuery<SocketMember>({
    query: isNumeric
      ? `
        UPDATE _socket_metadata.organization_members
        SET role_id = $1,
            project_scoped_roles = CASE WHEN $2::jsonb IS NOT NULL THEN $2::jsonb ELSE project_scoped_roles END
        WHERE organization_id = $3 AND id = $4
        RETURNING id, organization_id, primary_email, username, role_id,
                  coalesce(project_scoped_roles, '[]'::jsonb) as project_scoped_roles,
                  mfa_enabled, gotrue_id, created_at
      `
      : `
        UPDATE _socket_metadata.organization_members
        SET role_id = $1,
            project_scoped_roles = CASE WHEN $2::jsonb IS NOT NULL THEN $2::jsonb ELSE project_scoped_roles END
        WHERE organization_id = $3 AND (gotrue_id = $4 OR primary_email = $4)
        RETURNING id, organization_id, primary_email, username, role_id,
                  coalesce(project_scoped_roles, '[]'::jsonb) as project_scoped_roles,
                  mfa_enabled, gotrue_id, created_at
      `,
    parameters: [
      roleId,
      projectScopedRoles !== undefined ? JSON.stringify(projectScopedRoles) : null,
      org.id,
      gotrueIdOrId,
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to update member role')
  }

  return data[0]
}

export async function getSocketInvitationByToken(token: string) {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<{
    id: number
    organization_id: number
    organization_name: string
    organization_slug: string
    invited_email: string
    role_id: number
    role_scoped_projects: string[]
    token: string
    invited_at: string
    expires_at: string
    status: string
  }>({
    query: `
      SELECT i.id, i.organization_id, o.name as organization_name, o.slug as organization_slug,
             i.invited_email, i.role_id, i.token, i.invited_at, i.expires_at, i.status,
             coalesce(i.role_scoped_projects, '[]'::jsonb) as role_scoped_projects
      FROM _socket_metadata.organization_invitations i
      JOIN _socket_metadata.organizations o ON o.id = i.organization_id
      WHERE i.token_hash = $1 OR i.token = $2
    `,
    parameters: [hashInvitationToken(token), token],
  })

  if (
    error ||
    !data ||
    data.length === 0 ||
    readSecret(data[0].token, invitationPurpose(data[0])) !== token
  ) {
    return { token_does_not_exist: true }
  }

  const invite = data[0]
  const isExpired = new Date(invite.expires_at) < new Date() || invite.status !== 'pending'
  if (isExpired) {
    return { expired_token: true }
  }

  const roleNames: Record<number, string> = {
    1: 'Owner',
    2: 'Administrator',
    3: 'Developer',
    4: 'Read-only',
  }

  return {
    token_does_not_exist: false,
    expired_token: false,
    email_match: true,
    organization_name: invite.organization_name,
    organization_slug: invite.organization_slug,
    role_name: roleNames[invite.role_id] || 'Developer',
    invited_email: invite.invited_email,
  }
}

export async function acceptSocketInvitation(token: string, userEmail?: string, userId?: string) {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<SocketInvitation>({
    query: `SELECT * FROM _socket_metadata.organization_invitations WHERE token_hash = $1 OR token = $2`,
    parameters: [hashInvitationToken(token), token],
  })

  if (
    error ||
    !data ||
    data.length === 0 ||
    readSecret(data[0].token, invitationPurpose(data[0])) !== token
  ) {
    throw new Error('Invitation not found')
  }

  const invite = data[0]
  if (invite.status !== 'pending' || new Date(invite.expires_at) < new Date()) {
    throw new Error('Invitation has expired or already been accepted')
  }

  const email = userEmail || invite.invited_email
  const gotrueId = userId || `user-${Date.now()}`
  const username = email.split('@')[0]
  const projectRoles = invite.role_scoped_projects || []

  // Add to members
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.organization_members (
        organization_id, primary_email, username, role_id, gotrue_id, project_scoped_roles
      )
      VALUES ($1, $2, $3, $4, $5, $6::jsonb)
      ON CONFLICT (organization_id, primary_email)
      DO UPDATE SET role_id = EXCLUDED.role_id, gotrue_id = EXCLUDED.gotrue_id, project_scoped_roles = EXCLUDED.project_scoped_roles
    `,
    parameters: [
      invite.organization_id,
      email,
      username,
      invite.role_id,
      gotrueId,
      JSON.stringify(projectRoles),
    ],
  })

  // Mark invite as accepted
  await executeQuery({
    query: `UPDATE _socket_metadata.organization_invitations SET status = 'accepted' WHERE id = $1`,
    parameters: [invite.id],
  })

  return { success: true }
}

export interface SocketUserProfile {
  id: number
  gotrue_id: string
  primary_email: string
  username: string
  first_name: string
  last_name: string
}

export async function getSocketUserProfile(): Promise<SocketUserProfile> {
  await ensureMetadataSchema()

  const { data, error } = await executeQuery<SocketUserProfile>({
    query: `SELECT id, gotrue_id, primary_email, username, first_name, last_name FROM _socket_metadata.user_profiles ORDER BY id ASC LIMIT 1`,
  })

  if (error || !data || data.length === 0) {
    return {
      id: 1,
      gotrue_id: '00000000-0000-0000-0000-000000000001',
      primary_email: 'admin@socket.dev',
      username: 'admin',
      first_name: 'Socket',
      last_name: 'Admin',
    }
  }

  return data[0]
}

export async function updateSocketUserProfile(updates: {
  first_name?: string
  last_name?: string
  username?: string
  primary_email?: string
}): Promise<SocketUserProfile> {
  await ensureMetadataSchema()

  const current = await getSocketUserProfile()
  const firstName =
    updates.first_name !== undefined ? updates.first_name.trim() : current.first_name
  const lastName = updates.last_name !== undefined ? updates.last_name.trim() : current.last_name
  const username = updates.username !== undefined ? updates.username.trim() : current.username
  const primaryEmail =
    updates.primary_email !== undefined
      ? updates.primary_email.trim().toLowerCase()
      : current.primary_email

  const { data, error } = await executeQuery<SocketUserProfile>({
    query: `
      UPDATE _socket_metadata.user_profiles
      SET first_name = $1, last_name = $2, username = $3, primary_email = $4, updated_at = NOW()
      WHERE id = $5
      RETURNING id, gotrue_id, primary_email, username, first_name, last_name
    `,
    parameters: [firstName, lastName, username, primaryEmail, current.id],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to update profile')
  }

  // Also sync member record for org 1 if exists
  try {
    await executeQuery({
      query: `UPDATE _socket_metadata.organization_members SET primary_email = $1, username = $2 WHERE gotrue_id = $3`,
      parameters: [primaryEmail, username, current.gotrue_id],
    })
  } catch (err) {
    // Non-critical
  }

  return data[0]
}

// Access tokens are in ./access-tokens.ts

/**
 * Socket does not record dashboard actions yet, so the audit log is empty. It used to
 * return two made-up entries, one always dated "now". Fill this from a real table when
 * actions are recorded.
 */
export async function getSocketAuditLogs(): Promise<any[]> {
  return []
}

export async function getOrCreateCopilotSession(
  ref: string = 'default'
): Promise<{ id: string; created_at: string }> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<{ id: string; created_at: string }>({
    query: `SELECT id, created_at FROM _socket_metadata.copilot_sessions WHERE project_ref = $1 ORDER BY updated_at DESC LIMIT 1`,
    parameters: [ref],
  })

  if (data && data.length > 0) {
    return data[0]
  }

  const newId = `session_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
  await executeQuery({
    query: `INSERT INTO _socket_metadata.copilot_sessions (id, project_ref) VALUES ($1, $2)`,
    parameters: [newId, ref],
  })

  return { id: newId, created_at: new Date().toISOString() }
}

export async function deleteCopilotSession(sessionId: string): Promise<boolean> {
  await ensureMetadataSchema()
  await executeQuery({
    query: `DELETE FROM _socket_metadata.copilot_sessions WHERE id = $1`,
    parameters: [sessionId],
  })
  return true
}

export async function getCopilotMessages(sessionId: string): Promise<any[]> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<{
    id: string
    role: string
    content: string
    guide_event: any
    created_at: string
  }>({
    query: `SELECT id, role, content, guide_event, created_at FROM _socket_metadata.copilot_messages WHERE session_id = $1 ORDER BY created_at ASC`,
    parameters: [sessionId],
  })
  return data ?? []
}

export async function saveCopilotMessage(
  sessionId: string,
  message: { id: string; role: string; content: string; guide_event?: any }
): Promise<void> {
  await ensureMetadataSchema()
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.copilot_messages (id, session_id, role, content, guide_event)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (id) DO UPDATE SET content = $4
    `,
    parameters: [
      message.id,
      sessionId,
      message.role,
      message.content,
      JSON.stringify(message.guide_event ?? null),
    ],
  })

  await executeQuery({
    query: `UPDATE _socket_metadata.copilot_sessions SET updated_at = NOW() WHERE id = $1`,
    parameters: [sessionId],
  })
}

export async function getCopilotSettings(
  ref: string = 'default'
): Promise<{ warn_on_delete: boolean; model: string }> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<{
    warn_on_delete: boolean
    model: string
  }>({
    query: `SELECT warn_on_delete, model FROM _socket_metadata.copilot_settings WHERE project_ref = $1 LIMIT 1`,
    parameters: [ref],
  })

  if (data && data.length > 0) {
    return {
      warn_on_delete: data[0].warn_on_delete ?? true,
      model: data[0].model ?? 'auto',
    }
  }

  return { warn_on_delete: true, model: 'auto' }
}

export async function updateCopilotSettings(
  ref: string = 'default',
  settings: { warn_on_delete?: boolean; model?: string }
): Promise<boolean> {
  await ensureMetadataSchema()
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.copilot_settings (project_ref, warn_on_delete, model, updated_at)
      VALUES ($1, coalesce($2, true), coalesce($3, 'auto'), NOW())
      ON CONFLICT (project_ref) DO UPDATE
      SET warn_on_delete = coalesce($2, _socket_metadata.copilot_settings.warn_on_delete),
          model = coalesce($3, _socket_metadata.copilot_settings.model),
          updated_at = NOW()
    `,
    parameters: [ref, settings.warn_on_delete ?? null, settings.model ?? null],
  })
  return true
}

export interface SocketBranch {
  id: string
  project_ref: string
  parent_project_ref?: string
  name: string
  git_branch?: string
  is_default: boolean
  status: string
  preview_project_status: string
  db_schema: string
  persistent: boolean
  with_data: boolean
  created_at: string
  updated_at: string
}

/**
 * Preview address of a branch on this installation. Always derived from SUPABASE_PUBLIC_URL and
 * never read back from the database: older releases stored another deployment's domain there.
 */
export function getBranchAddress(name: string, isDefault = false) {
  const subdomain = isDefault
    ? `main.${PROJECT_ENDPOINT}`
    : `${name.toLowerCase()}-preview.${PROJECT_ENDPOINT}`
  return {
    subdomain,
    apiUrl: `${PROJECT_ENDPOINT_PROTOCOL}://${isDefault ? PROJECT_ENDPOINT : subdomain}`,
  }
}

export async function getSocketBranches(projectRef: string = 'default'): Promise<any[]> {
  await ensureMetadataSchema()

  // Ensure default main branch exists for this projectRef
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.branches (
        id, project_ref, name, git_branch, is_default, status, preview_project_status, db_schema
      )
      VALUES (
        $1, $2, 'main', 'main', TRUE, 'MIGRATIONS_PASSED', 'ACTIVE_HEALTHY', 'public'
      )
      ON CONFLICT (project_ref, name) DO NOTHING
    `,
    parameters: [`main_${projectRef}`, projectRef],
  })

  const { data, error } = await executeQuery<any>({
    query: `
      SELECT id, project_ref, name, git_branch, is_default, status,
             preview_project_status, db_schema, persistent, with_data,
             subdomain, custom_domain, ssl_status, api_url,
             kind, stack_ref, status_detail, merged_at, pr_number, pr_state,
             created_at, updated_at
      FROM _socket_metadata.branches
      WHERE project_ref = $1
      ORDER BY is_default DESC, created_at DESC
    `,
    parameters: [projectRef],
  })

  if (error || !data) {
    return [
      {
        id: `main_${projectRef}`,
        name: 'main',
        project_ref: projectRef,
        parent_project_ref: projectRef,
        git_branch: 'main',
        is_default: true,
        status: 'MIGRATIONS_PASSED',
        preview_project_status: 'ACTIVE_HEALTHY',
        persistent: true,
        with_data: true,
        subdomain: getBranchAddress('main', true).subdomain,
        custom_domain: null,
        ssl_status: 'active',
        api_url: getBranchAddress('main', true).apiUrl,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]
  }

  return data.map((b) => ({
    ...branchIdentity(b),
    custom_domain: b.custom_domain,
    ssl_status: b.ssl_status || 'active',
  }))
}

/**
 * What the dashboard needs to know about a branch row. A branch with a stack of its own is
 * reached under the ref of that stack; an older one under "<project>-<name>".
 */
function branchIdentity(b: any) {
  const ownStack = b.kind === 'stack' && !!b.stack_ref
  const address = getBranchAddress(b.name, b.is_default)
  return {
    id: b.id,
    name: b.name,
    project_ref: b.is_default
      ? b.project_ref
      : ownStack
        ? b.stack_ref
        : `${b.project_ref}-${b.name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`,
    parent_project_ref: b.project_ref,
    git_branch: b.git_branch || b.name,
    is_default: b.is_default,
    status: b.status || 'MIGRATIONS_PASSED',
    preview_project_status: b.preview_project_status || 'ACTIVE_HEALTHY',
    persistent: b.persistent ?? true,
    with_data: b.with_data ?? true,
    /** 'main', 'stack' (its own database, sign-ins and files) or 'schema' (the older kind) */
    kind: b.is_default ? 'main' : ownStack ? 'stack' : 'schema',
    status_detail: b.status_detail ?? null,
    merged_at: b.merged_at ?? null,
    /** Set on a branch that was made for a GitHub pull request */
    pr_number: b.pr_number ?? null,
    pr_url: b.pr_state?.url ?? null,
    db_schema: b.db_schema,
    subdomain: address.subdomain,
    // The API of a branch with its own stack is a path of this server's API
    api_url: ownStack ? `${defaultStack().publicUrl}/projects/${b.stack_ref}` : address.apiUrl,
    created_at: b.created_at,
    updated_at: b.updated_at,
  }
}

export async function updateSocketBranchDomain(branchId: string, domain: string): Promise<boolean> {
  await ensureMetadataSchema()
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
  const { error } = await executeQuery({
    query: `
      UPDATE _socket_metadata.branches
      SET custom_domain = $2,
          ssl_status = 'active',
          updated_at = NOW()
      WHERE id = $1
    `,
    parameters: [branchId, cleanDomain],
  })
  if (error) throw new Error(error.message)
  return true
}

export async function createSocketBranch({
  projectRef = 'default',
  branchName,
  gitBranch,
  withData = true,
}: {
  projectRef: string
  branchName: string
  gitBranch?: string
  withData?: boolean
}): Promise<any> {
  await ensureMetadataSchema()

  const cleanName = branchName.trim().replace(/[^a-zA-Z0-9_-]/g, '-')
  if (!cleanName) throw new Error('Branch name is invalid')

  const branchSchema = `branch_${cleanName.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
  const branchId = `branch_${cleanName}_${Math.random().toString(36).substring(2, 8)}`
  const childProjectRef = `${projectRef}-${cleanName.toLowerCase()}`
  const { subdomain: autoSubdomain, apiUrl: autoApiUrl } = getBranchAddress(cleanName)

  // A branch is reached under "<project>-<branch>". That must not be an ID a project answers to.
  const { data: sameId } = await executeQuery<{ ref: string }>({
    query: `SELECT ref FROM _socket_metadata.projects WHERE slug = $1 OR $1 = ANY(previous_slugs) LIMIT 1`,
    parameters: [childProjectRef],
  })
  if (sameId && sameId.length > 0) {
    throw new Error(
      `A project uses the ID "${childProjectRef}", now or before. Give the branch another name.`
    )
  }

  // 1. Provision isolated Postgres schema
  // The tables are a person's own, with defaults and checks that may call their functions, so
  // they are copied as the owner of the project
  await runWithDefaultStack(() =>
    executeProjectSql({ query: `CREATE SCHEMA IF NOT EXISTS "${branchSchema}";` })
  )

  // 2. Clone tables/data if withData is true
  if (withData) {
    await runWithDefaultStack(() => executeProjectSql({
      query: `
        DO $$
        DECLARE
          t record;
        BEGIN
          FOR t IN
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          LOOP
            BEGIN
              EXECUTE format('CREATE TABLE IF NOT EXISTS %I.%I (LIKE public.%I INCLUDING ALL)', '${branchSchema}', t.table_name, t.table_name);
              EXECUTE format('INSERT INTO %I.%I SELECT * FROM public.%I ON CONFLICT DO NOTHING', '${branchSchema}', t.table_name, t.table_name);
            EXCEPTION WHEN OTHERS THEN
              -- Continue even if one table has unsupported dependencies
            END;
          END LOOP;
        END $$;
      `,
    }))
  }

  // 3. Insert branch record into metadata
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.branches (
        id, project_ref, name, git_branch, is_default, status,
        preview_project_status, db_schema, persistent, with_data,
        subdomain, api_url, ssl_status
      )
      VALUES ($1, $2, $3, $4, FALSE, 'MIGRATIONS_PASSED', 'ACTIVE_HEALTHY', $5, TRUE, $6, $7, $8, 'active')
      ON CONFLICT (project_ref, name) DO UPDATE
      SET updated_at = NOW(), status = 'MIGRATIONS_PASSED', subdomain = $7, api_url = $8
    `,
    parameters: [
      branchId,
      projectRef,
      cleanName,
      gitBranch || cleanName,
      branchSchema,
      withData,
      autoSubdomain,
      autoApiUrl,
    ],
  })

  // 4. Register child project in _socket_metadata.projects so studio queries work
  const parentProj = await getSocketProjectByRef(projectRef)
  await executeQuery({
    query: `
      INSERT INTO _socket_metadata.projects (
        ref, name, organization_id, cloud_provider, status, region, db_schema,
        jwt_secret, anon_key, service_role_key
      )
      VALUES ($1, $2, $3, $4, 'ACTIVE_HEALTHY', $5, $6, $7, $8, $9)
      ON CONFLICT (ref) DO UPDATE SET db_schema = $6
    `,
    parameters: [
      childProjectRef,
      `${parentProj?.name || 'Project'} (${cleanName})`,
      parentProj?.organization_id || 1,
      parentProj?.cloud_provider || 'localhost',
      parentProj?.region || 'local',
      branchSchema,
      ...(['jwt_secret', 'anon_key', 'service_role_key'] as const).map((column) => {
        const value = parentProj?.[column]
        return value ? storeProjectSecret(childProjectRef, column, value) : null
      }),
    ],
  })

  await emitBranchEvent('project.branch_created', parentProj, { id: branchId, name: cleanName })

  return {
    id: branchId,
    name: cleanName,
    project_ref: childProjectRef,
    parent_project_ref: projectRef,
    git_branch: gitBranch || cleanName,
    is_default: false,
    status: 'MIGRATIONS_PASSED',
    preview_project_status: 'ACTIVE_HEALTHY',
    persistent: true,
    with_data: withData,
    subdomain: autoSubdomain,
    custom_domain: null,
    ssl_status: 'active',
    api_url: autoApiUrl,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

/** Tells the webhooks of the project a branch belongs to that it came or went. */
async function emitBranchEvent(
  type: 'project.branch_created' | 'project.branch_deleted',
  parent: SocketProject | null,
  branch: { id: string; name: string }
) {
  if (!parent) return
  await emitPlatformEvent({
    type,
    projectRef: parent.ref,
    organizationIds: [parent.organization_id],
    data: { project: projectData(parent), branch },
  })
}

export async function deleteSocketBranch(branchIdOrRef: string): Promise<boolean> {
  await ensureMetadataSchema()

  const { data } = await executeQuery<any>({
    query: `
      SELECT id, project_ref, name, is_default, db_schema
      FROM _socket_metadata.branches
      WHERE (id = $1 OR name = $1 OR project_ref || '-' || name = $1)
        AND kind IS DISTINCT FROM 'stack'
      ORDER BY id = $1 DESC
    `,
    parameters: [branchIdOrRef],
  })

  if (!data || data.length === 0) return false
  const branch = data[0]
  if (branch.id !== branchIdOrRef && data.length > 1) {
    throw new Error(`Several branches are called "${branchIdOrRef}". Delete the branch by its id.`)
  }

  if (branch.is_default || branch.name === 'main') {
    throw new Error('Cannot delete the default production branch')
  }

  // 1. Drop isolated schema, unless a branch of the same name in another project uses it too
  if (branch.db_schema && branch.db_schema !== 'public') {
    const sharing = await executeOrThrow<{ id: string }>({
      query: `SELECT id FROM _socket_metadata.branches WHERE db_schema = $1 AND id <> $2 LIMIT 1`,
      parameters: [branch.db_schema, branch.id],
    })
    if (!sharing?.length) {
      await executeOrThrow({
        query: `DROP SCHEMA IF EXISTS "${branch.db_schema}" CASCADE;`,
      })
    }
  }

  // 2. Delete branch record
  await executeQuery({
    query: `DELETE FROM _socket_metadata.branches WHERE id = $1`,
    parameters: [branch.id],
  })

  // 3. Delete child project record
  const childProjectRef = `${branch.project_ref}-${branch.name.toLowerCase()}`
  await executeQuery({
    query: `DELETE FROM _socket_metadata.projects WHERE ref = $1`,
    parameters: [childProjectRef],
  })
  await removeProjectEndpoints(childProjectRef)
  await emitBranchEvent('project.branch_deleted', await getSocketProjectByRef(branch.project_ref), {
    id: branch.id,
    name: branch.name,
  })

  return true
}

export async function getSocketBranchByIdOrRef(branchIdOrRef: string): Promise<any | null> {
  await ensureMetadataSchema()

  const { data } = await executeQuery<any>({
    query: `
      SELECT id, project_ref, name, git_branch, is_default, status,
             preview_project_status, db_schema, persistent, with_data,
             kind, stack_ref, status_detail, merged_at, pr_number, pr_state,
             created_at, updated_at
      FROM _socket_metadata.branches
      WHERE id = $1 OR stack_ref = $1 OR name = $1 OR project_ref || '-' || name = $1
      ORDER BY (id = $1 OR stack_ref = $1) DESC
      LIMIT 1
    `,
    parameters: [branchIdOrRef],
  })

  if (!data || data.length === 0) return null
  return branchIdentity(data[0])
}

export interface SocketStorageGateway {
  id: number
  project_ref: string
  name: string
  endpoint_url: string
  region: string
  access_key: string
  secret_key: string
  is_active: boolean
  created_at: string
}

/** The address is part of it, so that the secret cannot be sent anywhere else. */
export const storageGatewayPurpose = (
  row: Pick<SocketStorageGateway, 'project_ref' | 'endpoint_url'>
) => `storage-gateway:${JSON.stringify([row.project_ref, row.endpoint_url])}`

const openStorageGateway = (row: SocketStorageGateway): SocketStorageGateway => ({
  ...row,
  secret_key: readSecret(row.secret_key, storageGatewayPurpose(row)) ?? '',
})

export async function getSocketStorageGateways(
  projectRef: string
): Promise<SocketStorageGateway[]> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<SocketStorageGateway>({
    query: `SELECT * FROM _socket_metadata.remote_storage_gateways WHERE project_ref = $1 ORDER BY id DESC`,
    parameters: [projectRef],
  })
  if (error || !data) return []
  return data.map(openStorageGateway)
}

export async function createSocketStorageGateway(
  projectRef: string,
  gateway: {
    name: string
    endpoint_url: string
    region?: string
    access_key: string
    secret_key: string
  }
): Promise<SocketStorageGateway> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<SocketStorageGateway>({
    query: `
      INSERT INTO _socket_metadata.remote_storage_gateways (
        project_ref, name, endpoint_url, region, access_key, secret_key
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `,
    parameters: [
      projectRef,
      gateway.name,
      gateway.endpoint_url.trim(),
      gateway.region || 'us-east-1',
      gateway.access_key.trim(),
      storeSecret(
        gateway.secret_key.trim(),
        storageGatewayPurpose({
          project_ref: projectRef,
          endpoint_url: gateway.endpoint_url.trim(),
        })
      ),
    ],
  })
  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to save storage gateway')
  }
  return openStorageGateway(data[0])
}

export async function deleteSocketStorageGateway(id: number): Promise<boolean> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.remote_storage_gateways WHERE id = $1`,
    parameters: [id],
  })
  if (error) throw new Error(error.message)
  return true
}

export async function updateSocketStorageGateway(
  id: number,
  updates: Partial<
    Pick<SocketStorageGateway, 'name' | 'endpoint_url' | 'region' | 'access_key' | 'secret_key'>
  >
): Promise<SocketStorageGateway> {
  const current = await getSocketStorageGatewayById(id)
  if (!current) throw new Error('Failed to update storage gateway')
  // Sealed again in any case: the secret belongs to the address it was saved with
  const secretKey = updates.secret_key || current.secret_key
  const purpose = storageGatewayPurpose({
    project_ref: current.project_ref,
    endpoint_url: updates.endpoint_url || current.endpoint_url,
  })
  const { data, error } = await executeQuery<SocketStorageGateway>({
    query: `
      UPDATE _socket_metadata.remote_storage_gateways
      SET 
        name = COALESCE($2, name),
        endpoint_url = COALESCE($3, endpoint_url),
        region = COALESCE($4, region),
        access_key = COALESCE($5, access_key),
        secret_key = COALESCE($6, secret_key)
      WHERE id = $1
      RETURNING *;
    `,
    parameters: [
      id,
      updates.name || null,
      updates.endpoint_url || null,
      updates.region || null,
      updates.access_key || null,
      secretKey ? storeSecret(secretKey, purpose) : null,
    ],
  })
  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to update storage gateway')
  }
  return openStorageGateway(data[0])
}

export async function getSocketStorageGatewayById(
  id: number
): Promise<SocketStorageGateway | null> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<SocketStorageGateway>({
    query: `SELECT * FROM _socket_metadata.remote_storage_gateways WHERE id = $1`,
    parameters: [id],
  })
  if (!data || data.length === 0) return null
  return openStorageGateway(data[0])
}

export function createSigV4PresignedUrl({
  endpointUrl,
  region,
  accessKey,
  secretKey,
  bucket,
  key,
  expiresIn = 3600,
  method = 'GET',
}: {
  endpointUrl: string
  region: string
  accessKey: string
  secretKey: string
  bucket: string
  key: string
  expiresIn?: number
  method?: string
}): string {
  const cleanEndpoint = endpointUrl.trim().replace(/\/+$/, '')
  const urlObj = new URL(cleanEndpoint)
  const host = urlObj.host
  const path = `${urlObj.pathname}/${bucket}/${key}`.replace(/\/+/g, '/')
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.substring(0, 8)
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`

  const queryParams = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': expiresIn.toString(),
    'X-Amz-SignedHeaders': 'host',
  })

  const canonicalQueryString = Array.from(queryParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')

  const canonicalHeaders = `host:${host}\n`
  const signedHeaders = 'host'
  const payloadHash = 'UNSIGNED-PAYLOAD'

  const canonicalRequest = [
    method,
    path,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')

  const kDate = crypto.createHmac('sha256', `AWS4${secretKey}`).update(dateStamp).digest()
  const kRegion = crypto.createHmac('sha256', kDate).update(region).digest()
  const kService = crypto.createHmac('sha256', kRegion).update('s3').digest()
  const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest()
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  return `${urlObj.origin}${path}?${canonicalQueryString}&X-Amz-Signature=${signature}`
}

export async function listRemoteGatewayBuckets(id: number): Promise<string[]> {
  const gw = await getSocketStorageGatewayById(id)
  if (!gw) throw new Error('Gateway not found')

  const cleanUrl = gw.endpoint_url.trim().replace(/\/+$/, '')
  const res = await fetch(`${cleanUrl}/`, {
    headers: {
      Accept: 'application/xml',
      Authorization: `Bearer ${gw.secret_key}`,
    },
  }).catch((error) => {
    throw new Error(`Could not reach ${cleanUrl}: ${error.cause?.message ?? error.message}`)
  })
  if (!res.ok) throw new Error(`${cleanUrl} answered with status ${res.status}`)

  const text = await res.text()
  return Array.from(new Set(Array.from(text.matchAll(/<Name>(.*?)<\/Name>/g)).map((m) => m[1])))
}

export interface RemoteGatewayFile {
  key: string
  name: string
  size: number
  last_modified: string
  url: string
}

export async function listRemoteGatewayFiles(
  id: number,
  bucket: string,
  prefix?: string
): Promise<RemoteGatewayFile[]> {
  const gw = await getSocketStorageGatewayById(id)
  if (!gw) throw new Error('Gateway not found')

  const cleanUrl = gw.endpoint_url.trim().replace(/\/+$/, '')
  const query = prefix ? `?prefix=${encodeURIComponent(prefix)}` : ''

  try {
    const res = await fetch(`${cleanUrl}/${bucket}${query}`, {
      headers: {
        Accept: 'application/xml',
        Authorization: `Bearer ${gw.secret_key}`,
      },
    })
    if (!res.ok) throw new Error(`${cleanUrl} answered with status ${res.status}`)
    const text = await res.text()

    const files: RemoteGatewayFile[] = []
    const contentBlocks = text.split('<Contents>')
    for (let i = 1; i < contentBlocks.length; i++) {
      const block = contentBlocks[i].split('</Contents>')[0]
      const keyMatch = block.match(/<Key>(.*?)<\/Key>/)
      const sizeMatch = block.match(/<Size>(.*?)<\/Size>/)
      const lastModMatch = block.match(/<LastModified>(.*?)<\/LastModified>/)

      if (keyMatch) {
        const key = keyMatch[1]
        const size = sizeMatch ? parseInt(sizeMatch[1], 10) : 0
        const lastModified = lastModMatch ? lastModMatch[1] : new Date().toISOString()
        const presignedUrl = createSigV4PresignedUrl({
          endpointUrl: gw.endpoint_url,
          region: gw.region || 'us-east-1',
          accessKey: gw.access_key,
          secretKey: gw.secret_key,
          bucket,
          key,
          expiresIn: 86400, // 24 hours
        })

        files.push({
          key,
          name: key.split('/').pop() || key,
          size,
          last_modified: lastModified,
          url: presignedUrl,
        })
      }
    }

    return files
  } catch (err: any) {
    throw new Error(`Failed to list the files of ${bucket}: ${err.cause?.message ?? err.message}`)
  }
}

export async function deleteRemoteGatewayFile(
  id: number,
  bucket: string,
  key: string
): Promise<boolean> {
  const gw = await getSocketStorageGatewayById(id)
  if (!gw) throw new Error('Gateway not found')

  const cleanUrl = gw.endpoint_url.trim().replace(/\/+$/, '')
  const res = await fetch(`${cleanUrl}/${bucket}/${key}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${gw.secret_key}`,
    },
  })
  if (!res.ok) throw new Error(`${cleanUrl} answered with status ${res.status}`)
  return true
}

export interface SocketMySQLConnector {
  id: number
  project_ref: string
  name: string
  host: string
  port: number
  database_name: string
  username: string
  foreign_schema: string
  status: string
  auto_sync_enabled?: boolean
  sync_interval_mins?: number
  last_synced_at?: string
  sync_status?: string
  table_count?: number
  created_at: string
}

export async function getSocketMySQLConnectors(
  projectRef: string
): Promise<SocketMySQLConnector[]> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<SocketMySQLConnector>({
    query: `
      SELECT id, project_ref, name, host, port, database_name, username, foreign_schema, status,
             auto_sync_enabled, sync_interval_mins, last_synced_at, sync_status, table_count, created_at
      FROM _socket_metadata.remote_mysql_servers
      WHERE project_ref = $1
      ORDER BY id DESC
    `,
    parameters: [projectRef],
  })
  if (error || !data) return []
  return data
}

/** The address is part of it, so that the password cannot be sent anywhere else. */
export const mysqlPurpose = (row: { project_ref: string; host: string; port: number }) =>
  `mysql:${JSON.stringify([row.project_ref, row.host, Number(row.port)])}`

/** The Postgres image of docker-compose.yml comes without this extension. */
async function requireMySqlFdw(): Promise<void> {
  const available = await executeOrThrow<{ name: string }>({
    query: `SELECT name FROM pg_available_extensions WHERE name = 'mysql_fdw'`,
  })
  if (!available?.length) {
    throw new Error(
      'This Postgres server does not have the mysql_fdw extension, which foreign MySQL tables need. Install it on the database server first.'
    )
  }
  await executeOrThrow({ query: `CREATE EXTENSION IF NOT EXISTS mysql_fdw` })
}

/**
 * Who may use the tables imported from a remote MySQL server. They have no row security,
 * so visitors and signed-in app users get nothing: an operator who adds the schema to the
 * Data API would otherwise open the whole remote database to them. Running it again on a
 * sync also takes the rights away on servers that imported with an older version.
 */
export function foreignSchemaGrants(safeSchema: string) {
  return [
    `REVOKE ALL ON ALL TABLES IN SCHEMA "${safeSchema}" FROM anon, authenticated;`,
    `REVOKE ALL ON SCHEMA "${safeSchema}" FROM anon, authenticated;`,
    `GRANT USAGE ON SCHEMA "${safeSchema}" TO postgres, service_role;`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${safeSchema}" TO postgres, service_role;`,
  ].join('\n')
}

export async function syncSocketMySQLConnector(id: number): Promise<{
  success: boolean
  table_count: number
  tables: Array<{ table_name: string; column_count: number }>
}> {
  await ensureMetadataSchema()
  const { data: rows, error: fetchErr } = await executeQuery<{
    id: number
    project_ref: string
    host: string
    port: number
    database_name: string
    username: string
    password: string
    foreign_schema: string
  }>({
    query: `SELECT id, project_ref, host, port, database_name, username, password, foreign_schema FROM _socket_metadata.remote_mysql_servers WHERE id = $1`,
    parameters: [id],
  })

  if (fetchErr || !rows || rows.length === 0) {
    throw new Error('Connector not found')
  }

  const password = readSecret(rows[0].password, mysqlPurpose(rows[0]))
  if (password === undefined) {
    throw new Error('The saved password of this connection cannot be read. Add it again.')
  }
  const connector = { ...rows[0], password }
  const safeSchema = connector.foreign_schema
  const serverName = `mysql_srv_${safeSchema}`
  const port = connector.port || 3306

  await executeQuery({
    query: `UPDATE _socket_metadata.remote_mysql_servers SET sync_status = 'syncing' WHERE id = $1`,
    parameters: [id],
  })

  try {
    // 1. Ensure foreign server and mapping exist
    await requireMySqlFdw()
    await executeOrThrow({
      query: `
        CREATE SCHEMA IF NOT EXISTS "${safeSchema}";
        DROP SERVER IF EXISTS "${serverName}" CASCADE;
        CREATE SERVER "${serverName}"
          FOREIGN DATA WRAPPER mysql_fdw
          OPTIONS (host '${connector.host.trim().replace(/'/g, "''")}', port '${port}');
        CREATE USER MAPPING FOR postgres
          SERVER "${serverName}"
          OPTIONS (username '${connector.username.trim().replace(/'/g, "''")}', password '${connector.password.replace(/'/g, "''")}');
        CREATE USER MAPPING FOR supabase_admin
          SERVER "${serverName}"
          OPTIONS (username '${connector.username.trim().replace(/'/g, "''")}', password '${connector.password.replace(/'/g, "''")}');
      `,
    })

    // 2. Re-import Foreign Schema
    await executeOrThrow({
      query: `
        IMPORT FOREIGN SCHEMA "${connector.database_name.trim().replace(/"/g, '""')}"
          FROM SERVER "${serverName}"
          INTO "${safeSchema}";
        ${foreignSchemaGrants(safeSchema)}
      `,
    })

    // 3. Query imported tables
    const { data: tables } = await executeQuery<{
      table_name: string
      column_count: string
    }>({
      query: `
        SELECT 
          c.relname as table_name,
          (SELECT count(*)::text FROM information_schema.columns WHERE table_schema = $1 AND table_name = c.relname) as column_count
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'f'
        ORDER BY c.relname ASC
      `,
      parameters: [safeSchema],
    })

    const tableList = (tables || []).map((t) => ({
      table_name: t.table_name,
      column_count: parseInt(t.column_count || '0', 10),
    }))

    await executeQuery({
      query: `
        UPDATE _socket_metadata.remote_mysql_servers
        SET sync_status = 'synced',
            last_synced_at = NOW(),
            table_count = $2
        WHERE id = $1
      `,
      parameters: [id, tableList.length],
    })

    return {
      success: true,
      table_count: tableList.length,
      tables: tableList,
    }
  } catch (err: any) {
    await executeQuery({
      query: `UPDATE _socket_metadata.remote_mysql_servers SET sync_status = 'error' WHERE id = $1`,
      parameters: [id],
    })
    throw err
  }
}

export async function getSocketMySQLConnectorTables(id: number): Promise<
  Array<{
    table_name: string
    column_count: number
    columns: Array<{
      column_name: string
      data_type: string
      is_nullable: string
    }>
  }>
> {
  await ensureMetadataSchema()
  const { data: rows } = await executeQuery<{ foreign_schema: string }>({
    query: `SELECT foreign_schema FROM _socket_metadata.remote_mysql_servers WHERE id = $1`,
    parameters: [id],
  })
  if (!rows || rows.length === 0) return []
  const schema = rows[0].foreign_schema

  const { data: cols } = await executeQuery<{
    table_name: string
    column_name: string
    data_type: string
    is_nullable: string
  }>({
    query: `
      SELECT table_name, column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY table_name, ordinal_position
    `,
    parameters: [schema],
  })

  if (!cols) return []

  const tableMap = new Map<
    string,
    Array<{ column_name: string; data_type: string; is_nullable: string }>
  >()
  for (const c of cols) {
    if (!tableMap.has(c.table_name)) {
      tableMap.set(c.table_name, [])
    }
    tableMap.get(c.table_name)!.push({
      column_name: c.column_name,
      data_type: c.data_type,
      is_nullable: c.is_nullable,
    })
  }

  return Array.from(tableMap.entries()).map(([table_name, columns]) => ({
    table_name,
    column_count: columns.length,
    columns,
  }))
}

export async function getSocketMySQLConnectorTableData(
  id: number,
  tableName: string
): Promise<{ columns: string[]; rows: any[] }> {
  await ensureMetadataSchema()
  const { data: rows } = await executeQuery<{ foreign_schema: string }>({
    query: `SELECT foreign_schema FROM _socket_metadata.remote_mysql_servers WHERE id = $1`,
    parameters: [id],
  })
  if (!rows || rows.length === 0) {
    throw new Error('Connector not found')
  }
  const schema = rows[0].foreign_schema
  const safeTable = tableName.replace(/[^a-zA-Z0-9_]/g, '')

  const { data, error } = await executeQuery<any>({
    query: `SELECT * FROM "${schema}"."${safeTable}" LIMIT 50;`,
  })

  if (error) {
    throw new Error(error.message)
  }

  const columns = data && data.length > 0 ? Object.keys(data[0]) : []
  return {
    columns,
    rows: data || [],
  }
}

export async function updateSocketMySQLConnector(
  id: number,
  update: { auto_sync_enabled?: boolean; sync_interval_mins?: number }
): Promise<boolean> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `
      UPDATE _socket_metadata.remote_mysql_servers
      SET auto_sync_enabled = COALESCE($2, auto_sync_enabled),
          sync_interval_mins = COALESCE($3, sync_interval_mins)
      WHERE id = $1
    `,
    parameters: [id, update.auto_sync_enabled ?? null, update.sync_interval_mins ?? null],
  })
  if (error) throw new Error(error.message)
  return true
}

export async function createSocketMySQLConnector(
  projectRef: string,
  connector: {
    name: string
    host: string
    port?: number
    database_name: string
    username: string
    password: string
    foreign_schema: string
  }
): Promise<SocketMySQLConnector> {
  await ensureMetadataSchema()
  const port = connector.port || 3306
  const safeSchema = connector.foreign_schema
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
  const serverName = `mysql_srv_${safeSchema}`

  // 1. Ensure mysql_fdw extension and foreign schema exist
  await requireMySqlFdw()
  await executeOrThrow({
    query: `
      CREATE SCHEMA IF NOT EXISTS "${safeSchema}";
    `,
  })

  // 2. Create Foreign Server
  await executeOrThrow({
    query: `
      DROP SERVER IF EXISTS "${serverName}" CASCADE;
      CREATE SERVER "${serverName}"
        FOREIGN DATA WRAPPER mysql_fdw
        OPTIONS (host '${connector.host.trim().replace(/'/g, "''")}', port '${port}');
    `,
  })

  // 3. Create User Mappings for both postgres and supabase_admin
  await executeOrThrow({
    query: `
      CREATE USER MAPPING FOR postgres
        SERVER "${serverName}"
        OPTIONS (username '${connector.username.trim().replace(/'/g, "''")}', password '${connector.password.replace(/'/g, "''")}');
      CREATE USER MAPPING FOR supabase_admin
        SERVER "${serverName}"
        OPTIONS (username '${connector.username.trim().replace(/'/g, "''")}', password '${connector.password.replace(/'/g, "''")}');
    `,
  })

  // 4. Import Foreign Schema from MySQL into PostgreSQL
  const { error: importError } = await executeQuery({
    query: `
      IMPORT FOREIGN SCHEMA "${connector.database_name.trim().replace(/"/g, '""')}"
        FROM SERVER "${serverName}"
        INTO "${safeSchema}";
      ${foreignSchemaGrants(safeSchema)}
    `,
  })

  if (importError) {
    await executeQuery({
      query: `DROP SERVER IF EXISTS "${serverName}" CASCADE;`,
    })
    throw new Error(`Failed to import MySQL schema: ${importError.message}`)
  }

  // Count initial tables
  const { data: countData } = await executeQuery<{ count: string }>({
    query: `
      SELECT count(*)::text as count FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'f'
    `,
    parameters: [safeSchema],
  })
  const initialCount = parseInt(countData?.[0]?.count || '0', 10)

  // 5. Save to metadata table
  const { data, error } = await executeQuery<SocketMySQLConnector>({
    query: `
      INSERT INTO _socket_metadata.remote_mysql_servers (
        project_ref, name, host, port, database_name, username, password, foreign_schema, status,
        last_synced_at, sync_status, table_count
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', NOW(), 'synced', $9)
      RETURNING id, project_ref, name, host, port, database_name, username, foreign_schema, status,
                auto_sync_enabled, sync_interval_mins, last_synced_at, sync_status, table_count, created_at
    `,
    parameters: [
      projectRef,
      connector.name.trim(),
      connector.host.trim(),
      port,
      connector.database_name.trim(),
      connector.username.trim(),
      storeSecret(
        connector.password,
        mysqlPurpose({ project_ref: projectRef, host: connector.host.trim(), port })
      ),
      safeSchema,
      initialCount,
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to save MySQL connector metadata')
  }

  return data[0]
}

export async function deleteSocketMySQLConnector(id: number): Promise<boolean> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<{ foreign_schema: string }>({
    query: `SELECT foreign_schema FROM _socket_metadata.remote_mysql_servers WHERE id = $1`,
    parameters: [id],
  })

  if (data && data.length > 0) {
    const safeSchema = data[0].foreign_schema
    await executeQuery({
      query: `DROP SCHEMA IF EXISTS "${safeSchema}" CASCADE;`,
    })
  }

  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.remote_mysql_servers WHERE id = $1`,
    parameters: [id],
  })
  if (error) throw new Error(error.message)
  return true
}

export async function testSocketMySQLConnector(connector: {
  host: string
  port?: number
  database_name: string
  username: string
  password: string
}): Promise<{ success: boolean; message: string; tableCount?: number }> {
  await ensureMetadataSchema()
  const port = connector.port || 3306
  const testServer = `test_mysql_${Date.now().toString(36)}`
  const testSchema = `_test_${Date.now().toString(36)}`

  try {
    await requireMySqlFdw()
    await executeOrThrow({
      query: `
        CREATE SCHEMA IF NOT EXISTS "${testSchema}";
        CREATE SERVER "${testServer}"
          FOREIGN DATA WRAPPER mysql_fdw
          OPTIONS (host '${connector.host.trim().replace(/'/g, "''")}', port '${port}');
        CREATE USER MAPPING FOR postgres
          SERVER "${testServer}"
          OPTIONS (username '${connector.username.trim().replace(/'/g, "''")}', password '${connector.password.replace(/'/g, "''")}');
        IMPORT FOREIGN SCHEMA "${connector.database_name.trim().replace(/"/g, '""')}"
          FROM SERVER "${testServer}"
          INTO "${testSchema}";
      `,
    })

    const { data: tables } = await executeQuery<{ table_name: string }>({
      query: `
        SELECT table_name FROM information_schema.tables WHERE table_schema = $1
      `,
      parameters: [testSchema],
    })

    const count = tables ? tables.length : 0

    await executeQuery({
      query: `
        DROP SCHEMA IF EXISTS "${testSchema}" CASCADE;
        DROP SERVER IF EXISTS "${testServer}" CASCADE;
      `,
    })

    return {
      success: true,
      message: `Connection successful! Discovered ${count} table(s) in remote MySQL database '${connector.database_name}'.`,
      tableCount: count,
    }
  } catch (err: any) {
    await executeQuery({
      query: `
        DROP SCHEMA IF EXISTS "${testSchema}" CASCADE;
        DROP SERVER IF EXISTS "${testServer}" CASCADE;
      `,
    }).catch(() => {})

    return {
      success: false,
      message: err.message || 'Failed to connect to remote MySQL database',
    }
  }
}

export interface SocketComputeNode {
  id: number
  project_ref: string
  node_id: string
  name: string
  auth_token: string
  role: string
  cpu_cores: number
  cpu_usage_pct: number
  memory_total_mb: number
  memory_used_mb: number
  disk_free_gb: number
  os_info: string
  ip_address?: string
  status: string
  last_heartbeat: string
  created_at: string
}

/** Only a fingerprint of a worker's token is kept. The token is shown once. */
export const hashComputeToken = (token: string) =>
  `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`

export const signComputeNode = (row: { project_ref: string; auth_token: string }) =>
  signRecord('compute-node', [row.project_ref, row.auth_token])

type SignedTask = {
  task_id: string
  project_ref: string
  task_type: string
  command?: string | null
  payload?: unknown
}
const taskFields = (row: SignedTask) => [
  row.task_id,
  row.project_ref,
  row.task_type,
  row.command ?? '',
  jsonField(row.payload ?? {}),
]
export const signComputeTask = (row: SignedTask) => signRecord('compute-task', taskFields(row))

export async function getSocketComputeNodes(projectRef: string): Promise<SocketComputeNode[]> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<SocketComputeNode>({
    query: `
      SELECT id, project_ref, node_id, name, auth_token, role, cpu_cores, cpu_usage_pct,
             memory_total_mb, memory_used_mb, disk_free_gb, os_info, ip_address,
             CASE
               WHEN last_heartbeat > NOW() - INTERVAL '30 seconds' THEN 'online'
               ELSE 'offline'
             END AS status,
             last_heartbeat, created_at
      FROM _socket_metadata.compute_nodes
      WHERE project_ref = $1
      ORDER BY last_heartbeat DESC
    `,
    parameters: [projectRef],
  })
  if (error || !data) return []
  return data.map((node) => ({ ...node, auth_token: '' }))
}

export async function registerSocketComputeNode(
  projectRef: string,
  name: string,
  role: string = 'worker'
): Promise<SocketComputeNode> {
  await ensureMetadataSchema()
  // The token lets a worker receive commands, so it must not be guessable
  const token = `sk_cluster_${crypto.randomBytes(24).toString('hex')}`
  const nodeId = `node_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`

  const { data, error } = await executeQuery<SocketComputeNode>({
    query: `
      INSERT INTO _socket_metadata.compute_nodes (
        project_ref, node_id, name, auth_token, role, status, signature
      )
      VALUES ($1, $2, $3, $4, $5, 'pending', $6)
      RETURNING *
    `,
    parameters: [
      projectRef,
      nodeId,
      name.trim(),
      hashComputeToken(token),
      role,
      signComputeNode({ project_ref: projectRef, auth_token: hashComputeToken(token) }),
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to register compute node')
  }

  return { ...data[0], auth_token: token }
}

export async function deleteSocketComputeNode(id: number): Promise<boolean> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `DELETE FROM _socket_metadata.compute_nodes WHERE id = $1`,
    parameters: [id],
  })
  if (error) throw new Error(error.message)
  return true
}

/**
 * True when the token was issued by registering a compute node in Studio.
 */
export async function isKnownComputeToken(authToken: string): Promise<boolean> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<{
    project_ref: string
    auth_token: string
    signature: string | null
  }>({
    query: `SELECT project_ref, auth_token, signature FROM _socket_metadata.compute_nodes WHERE auth_token IN ($1, $2)`,
    parameters: [hashComputeToken(authToken), authToken],
  })
  if (error) throw new Error(error.message)
  return !!data?.some((row) =>
    recordIsGenuine(row.signature, 'compute-node', [row.project_ref, row.auth_token])
  )
}

export async function recordSocketComputeHeartbeat(heartbeat: {
  node_id: string
  name?: string
  auth_token: string
  cpu_cores?: number
  cpu_usage_pct?: number
  memory_total_mb?: number
  memory_used_mb?: number
  disk_free_gb?: number
  os_info?: string
  role?: string
  ip_address?: string
}): Promise<boolean> {
  await ensureMetadataSchema()
  const { error } = await executeQuery({
    query: `
      INSERT INTO _socket_metadata.compute_nodes (
        project_ref, node_id, name, auth_token, role, cpu_cores, cpu_usage_pct,
        memory_total_mb, memory_used_mb, disk_free_gb, os_info, ip_address, status, last_heartbeat, signature
      )
      VALUES (
        'default', $1, COALESCE($2, 'Worker Node'), $3, COALESCE($4, 'worker'),
        COALESCE($5, 1), COALESCE($6::numeric, 0), COALESCE($7, 1024), COALESCE($8, 256),
        COALESCE($9::numeric, 10), $10, $11, 'online', NOW(), $12
      )
      ON CONFLICT (node_id) DO UPDATE SET
        name = COALESCE(EXCLUDED.name, _socket_metadata.compute_nodes.name),
        cpu_cores = EXCLUDED.cpu_cores,
        cpu_usage_pct = EXCLUDED.cpu_usage_pct,
        memory_total_mb = EXCLUDED.memory_total_mb,
        memory_used_mb = EXCLUDED.memory_used_mb,
        disk_free_gb = EXCLUDED.disk_free_gb,
        os_info = COALESCE(EXCLUDED.os_info, _socket_metadata.compute_nodes.os_info),
        ip_address = COALESCE(EXCLUDED.ip_address, _socket_metadata.compute_nodes.ip_address),
        status = 'online',
        last_heartbeat = NOW()
      -- One worker's token cannot overwrite another worker's row
      WHERE _socket_metadata.compute_nodes.auth_token = EXCLUDED.auth_token;
    `,
    parameters: [
      heartbeat.node_id,
      heartbeat.name || 'Remote Worker',
      hashComputeToken(heartbeat.auth_token),
      heartbeat.role || 'worker',
      heartbeat.cpu_cores || 1,
      heartbeat.cpu_usage_pct || 0,
      heartbeat.memory_total_mb || 1024,
      heartbeat.memory_used_mb || 256,
      heartbeat.disk_free_gb || 10,
      heartbeat.os_info || 'Linux',
      heartbeat.ip_address || '',
      signComputeNode({
        project_ref: 'default',
        auth_token: hashComputeToken(heartbeat.auth_token),
      }),
    ],
  })
  if (error) throw new Error(error.message)
  return true
}

export interface SocketComputeTask {
  id: number
  task_id: string
  project_ref: string
  node_id: string
  node_name?: string
  title: string
  task_type: string
  command?: string
  payload?: any
  status: 'pending' | 'running' | 'completed' | 'failed'
  output?: string
  exit_code?: number
  created_at: string
  started_at?: string
  completed_at?: string
}

export async function dispatchSocketComputeTask(
  projectRef: string,
  task: {
    node_id?: string
    title: string
    task_type: string
    command?: string
    payload?: any
  }
): Promise<SocketComputeTask> {
  await ensureMetadataSchema()
  const taskId = `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`

  const { data, error } = await executeQuery<SocketComputeTask>({
    query: `
      INSERT INTO _socket_metadata.compute_tasks (
        task_id, project_ref, node_id, title, task_type, command, payload, status, signature
      )
      VALUES ($1, $2, COALESCE($3, 'any'), $4, $5, $6, $7, 'pending', $8)
      RETURNING *
    `,
    parameters: [
      taskId,
      projectRef,
      task.node_id || 'any',
      task.title,
      task.task_type || 'bash_command',
      task.command || '',
      JSON.stringify(task.payload || {}),
      signComputeTask({
        task_id: taskId,
        project_ref: projectRef,
        task_type: task.task_type || 'bash_command',
        command: task.command || '',
        payload: task.payload || {},
      }),
    ],
  })

  if (error || !data || data.length === 0) {
    throw new Error(error?.message || 'Failed to dispatch compute task')
  }

  return data[0]
}

export async function getSocketComputeTasks(projectRef: string): Promise<SocketComputeTask[]> {
  await ensureMetadataSchema()
  const { data, error } = await executeQuery<SocketComputeTask>({
    query: `
      SELECT t.id, t.task_id, t.project_ref, t.node_id, t.title, t.task_type, t.command,
             t.payload, t.status, t.output, t.exit_code, t.created_at, t.started_at, t.completed_at,
             COALESCE(n.name, t.node_id) as node_name
      FROM _socket_metadata.compute_tasks t
      LEFT JOIN _socket_metadata.compute_nodes n ON t.node_id = n.node_id
      WHERE t.project_ref = $1
      ORDER BY t.id DESC
      LIMIT 100
    `,
    parameters: [projectRef],
  })
  if (error || !data) return []
  return data
}

/**
 * Hands a worker its pending tasks. Tasks addressed to a node go only to the holder of
 * that node's token, so one worker cannot collect another worker's commands.
 */
export async function pullPendingComputeTasks(
  nodeId: string,
  authToken: string
): Promise<SocketComputeTask[]> {
  await ensureMetadataSchema()
  const { data } = await executeQuery<SocketComputeTask & { signature: string | null }>({
    query: `
      UPDATE _socket_metadata.compute_tasks
      SET status = 'running', started_at = NOW(), node_id = $1
      WHERE id IN (
        SELECT id FROM _socket_metadata.compute_tasks
        WHERE (node_id = $1 OR node_id = 'any') AND status = 'pending'
        ORDER BY id ASC
        LIMIT 5
      )
      AND EXISTS (
        SELECT 1 FROM _socket_metadata.compute_nodes n
        WHERE n.node_id = $1 AND n.auth_token IN ($2, $3)
      )
      RETURNING *
    `,
    parameters: [nodeId, hashComputeToken(authToken), authToken],
  })
  // A worker runs what it is given, so only what this dashboard sent is given to it
  return (data ?? []).flatMap(({ signature, ...task }) =>
    recordIsGenuine(signature, 'compute-task', taskFields(task)) ? [task] : []
  )
}

/**
 * Stores a task result. Returns false unless the token belongs to the node that ran the task.
 */
export async function completeSocketComputeTask(
  taskId: string,
  authToken: string,
  result: {
    status: 'completed' | 'failed'
    output: string
    exit_code?: number
  }
): Promise<boolean> {
  if (!(await isKnownComputeToken(authToken))) return false
  const { data, error } = await executeQuery<{ id: number }>({
    query: `
      UPDATE _socket_metadata.compute_tasks t
      SET status = $2, output = $3, exit_code = $4, completed_at = NOW()
      FROM _socket_metadata.compute_nodes n
      WHERE t.task_id = $1 AND n.node_id = t.node_id AND n.auth_token IN ($5, $6)
      RETURNING t.id
    `,
    parameters: [
      taskId,
      result.status,
      result.output,
      result.exit_code ?? 0,
      hashComputeToken(authToken),
      authToken,
    ],
  })
  if (error) throw new Error(error.message)
  return !!data && data.length > 0
}

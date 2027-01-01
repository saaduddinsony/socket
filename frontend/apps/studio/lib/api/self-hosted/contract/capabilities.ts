// The capabilities document: what this install can do, in terms a tool can read.
//
// Every Socket edition answers GET /socket/v1/capabilities in this shape. A feature is
//   native       it runs as the full edition runs it
//   emulated     it does the same job another way
//   stored       the install keeps it and exports it again, but cannot run it
//   unavailable  it is not here
// so a dashboard or a command-line tool can hide or warn instead of failing.

import { isDashboardAuthEnabled } from '../dashboard-auth'
import { BUNDLE_FORMAT, CONTRACT_VERSION, SOCKET_RELEASE } from './version'

export type FeatureStatus = 'native' | 'emulated' | 'stored' | 'unavailable'
export type Feature = { status: FeatureStatus; note?: string }

export type Capabilities = {
  contract: string
  edition: 'full' | 'local' | 'php' | 'wordpress'
  version: string
  project: { ref: string }
  engine: { database: string; version: string; extensions: string[] }
  bundle: { reads: number[]; writes: number }
  features: Record<string, Feature>
}

export type CapabilityFacts = {
  ref: string
  /** A project created after the first one: its own database, Auth, Data API and storage */
  ownStack: boolean
  /** The project runs on another server than the dashboard, with the basic services only */
  onJoinedServer?: boolean
  /** The optional services switched on for a project with its own stack */
  services?: Record<string, boolean>
  databaseVersion: string
  extensions: string[]
  /** What the Auth service reports about itself, or null when it did not answer */
  auth: {
    disable_signup?: boolean
    mailer_autoconfirm?: boolean
    external?: Record<string, boolean>
  } | null
  storageUp: boolean
  /** The project's functions service answers through the gateway */
  functionsUp: boolean
  /** False for a project whose Storage was started by an older release */
  vectorBuckets: boolean
  analyticsBuckets: boolean
}

const yes = (note?: string): Feature => ({ status: 'native', ...(note ? { note } : {}) })
const no = (note: string): Feature => ({ status: 'unavailable', note })
const when = (condition: boolean, note: string): Feature => (condition ? yes() : no(note))

export function buildCapabilities(facts: CapabilityFacts): Capabilities {
  const has = (extension: string) => facts.extensions.includes(extension)
  const external = facts.auth?.external ?? {}
  const authDown = 'The Auth service did not answer'
  const mainServerOnly = 'Only for projects on the main server, and this one runs on another'
  const functionsOff = facts.onJoinedServer
    ? mainServerOnly
    : facts.ownStack
      ? 'Functions are not switched on for this project'
      : 'The functions service did not answer'
  const oauth = Object.entries(external).some(
    ([provider, enabled]) => enabled && !['email', 'phone', 'anonymous_users'].includes(provider)
  )
  // A project created after the first one has these only while their switch is on
  const on = (service: string) => facts.services?.[service] === true
  const switchedOff = (label: string) =>
    facts.onJoinedServer ? mainServerOnly : `${label} is switched off for this project`
  const realtime = facts.ownStack && !on('realtime') ? no(switchedOff('Realtime')) : yes()
  const storageOlder =
    'The storage service of this project is from an older release, or did not answer'

  return {
    contract: CONTRACT_VERSION,
    edition: 'full',
    version: SOCKET_RELEASE,
    project: { ref: facts.ref },
    engine: {
      database: 'postgres',
      version: facts.databaseVersion,
      extensions: [...facts.extensions].sort(),
    },
    bundle: {
      reads: Array.from({ length: BUNDLE_FORMAT }, (_, index) => index + 1),
      writes: BUNDLE_FORMAT,
    },
    features: {
      rest: yes(),
      'rest.rpc': yes(),
      'rest.embedding': yes(),
      'auth.password': facts.auth
        ? when(external.email !== false, 'Email sign-in is turned off')
        : no(authDown),
      'auth.admin': facts.auth ? yes() : no(authDown),
      'auth.signup': facts.auth
        ? when(facts.auth.disable_signup === false, 'Public signup is turned off')
        : no(authDown),
      'auth.anonymous': facts.auth
        ? when(external.anonymous_users === true, 'Anonymous sign-in is turned off')
        : no(authDown),
      'auth.magic_link': facts.auth ? yes() : no(authDown),
      'auth.oauth': facts.auth ? when(oauth, 'No sign-in provider is set up') : no(authDown),
      'auth.mfa': facts.auth ? yes() : no(authDown),
      storage: when(facts.storageUp, 'The storage service did not answer'),
      'storage.signed_urls': when(facts.storageUp, 'The storage service did not answer'),
      'storage.policies': when(facts.storageUp, 'The storage service did not answer'),
      'storage.image_transform':
        facts.ownStack && !on('images')
          ? no(switchedOff('Image resizing'))
          : when(facts.storageUp, 'The storage service did not answer'),
      'storage.resumable_uploads': when(facts.storageUp, 'The storage service did not answer'),
      'storage.vector_buckets': when(facts.vectorBuckets, storageOlder),
      'storage.analytics_buckets': when(
        facts.analyticsBuckets,
        facts.onJoinedServer ? mainServerOnly : storageOlder
      ),
      'realtime.broadcast': realtime,
      'realtime.presence': realtime,
      'realtime.postgres_changes': realtime,
      'realtime.replay': realtime,
      'database.sql': yes(),
      'database.sql_functions': yes(),
      'database.triggers': yes(),
      'database.extensions': yes(),
      'database.sql_policies': yes(),
      'database.vector': when(has('vector'), 'The vector extension is not installed'),
      'database.cron': when(has('pg_cron'), 'The pg_cron extension is not installed'),
      'functions.typescript': when(facts.functionsUp, functionsOff),
      'functions.secrets': when(facts.functionsUp, functionsOff),
      'functions.schedules': when(facts.functionsUp, functionsOff),
      'functions.php': no('PHP functions run on the PHP edition'),
      'admin.settings': yes(),
      'admin.schema_apply': yes(),
      'admin.export': yes(),
      'admin.import': yes(),
      // Export and import carry the server functions too, with the names of their secrets
      'admin.bundle_functions': yes(),
      // and the sign-in settings, without their secrets
      'admin.bundle_auth': yes(),
      'admin.rows': yes(),
      // Rows and users can arrive without waking the project's triggers
      'admin.quiet': yes(),
      'admin.users': facts.auth ? yes() : no(authDown),
      'backups': yes('Database and uploaded files'),
      'backups.restore': yes(
        facts.onJoinedServer
          ? 'Into a new project on the main server'
          : 'In place with undo, or into a new project'
      ),
      'backups.offsite': yes('Encrypted copies on S3-compatible storage'),
      'backups.point_in_time': facts.onJoinedServer
        ? no(mainServerOnly)
        : yes('Turned on per project'),
      // For the people who run the install: both take an access token made in the dashboard
      'tools.supabase_cli': yes(),
      'tools.mcp': yes(),
      // Apps connect to the MCP address by sending a person to approve them in the dashboard
      'tools.mcp_sign_in': when(
        isDashboardAuthEnabled(),
        'This server has no dashboard login, so nobody could approve an app'
      ),
    },
  }
}

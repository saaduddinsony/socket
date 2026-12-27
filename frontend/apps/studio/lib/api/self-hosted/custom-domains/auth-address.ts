// The address a project's Auth service gives to people: in the links of its emails, and to
// Google, GitHub and the others as the place to send people back to.
//
// It is a file of its own next to the settings of the Auth pages. GoTrue reads every *.env
// file of the folder, again when one changes, and keeps the last value of a variable that
// disappears. So the file is never removed: without a domain it holds the normal address.

import fs from 'node:fs/promises'
import path from 'node:path'

const FILE = '40-address.env'

/** Every service with a redirect address in docker-compose.yml. A test keeps them equal. */
export const SIGN_IN_SERVICES = [
  'APPLE',
  'AZURE',
  'BITBUCKET',
  'DISCORD',
  'FACEBOOK',
  'FIGMA',
  'GITHUB',
  'GITLAB',
  'GOOGLE',
  'KAKAO',
  'KEYCLOAK',
  'LINKEDIN_OIDC',
  'NOTION',
  'SLACK',
  'SLACK_OIDC',
  'SPOTIFY',
  'TWITCH',
  'TWITTER',
  'WORKOS',
  'ZOOM',
  'X',
]

/** @param base the public address of the server's API, without a slash at the end */
export function authAddressFile(ref: string, base: string, hostname: string | null): string {
  const prefix = hostname || ref === 'default' ? '' : `/projects/${ref}`
  const address = hostname ? `https://${hostname}` : `${base}${prefix}`
  return [
    '# Written by Socket Studio. The address comes from the custom domain of the project.',
    `API_EXTERNAL_URL="${address}"`,
    // GoTrue puts these behind the host of the address above and drops its path, so the
    // path of a project has to be in them
    ...['INVITE', 'CONFIRMATION', 'RECOVERY', 'EMAIL_CHANGE'].map(
      (mail) => `GOTRUE_MAILER_URLPATHS_${mail}="${prefix}/auth/v1/verify"`
    ),
    ...SIGN_IN_SERVICES.map(
      (service) => `GOTRUE_EXTERNAL_${service}_REDIRECT_URI="${address}/auth/v1/callback"`
    ),
    '',
  ].join('\n')
}

/** Hands the address to the Auth service of a project. Returns whether anything changed. */
export async function writeAuthAddress(ref: string, hostname: string | null): Promise<boolean> {
  const root = process.env.AUTH_CONFIG_DIR
  const base = (process.env.SUPABASE_PUBLIC_URL ?? '').replace(/\/+$/, '')
  if (!root || !/^https?:\/\/[^\s"\\$]+$/.test(base)) return false
  const dir = ref === 'default' ? root : path.join(root, 'projects', ref)
  const file = path.join(dir, FILE)
  const current = await fs.readFile(file, 'utf8').catch(() => null)
  // The default project has all of this from docker-compose.yml until a domain changes it
  if (current === null && ref === 'default' && !hostname) return false
  const next = authAddressFile(ref, base, hostname)
  if (current === next) return false
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(`${file}.tmp`, next, { mode: 0o644 })
  await fs.rename(`${file}.tmp`, file)
  return true
}

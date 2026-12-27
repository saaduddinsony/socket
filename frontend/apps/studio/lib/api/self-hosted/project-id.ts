// The ID of a project as people see it: in the dashboard's address and, for a project with a
// stack of its own, in its API address (`/projects/<id>`).
//
// It is not what the server names things with. Containers, volumes, keys and backups carry the
// project's internal ID, which is given once and never changes. So changing the ID here moves
// no data, and the IDs a project had before keep leading to it.
//
// Pure functions, used by the dashboard and by the API.

export const PROJECT_ID_MIN_LENGTH = 3
export const PROJECT_ID_MAX_LENGTH = 40

const PROJECT_ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

/** Words that are pages or API paths of Socket, or that would read as something else */
export const RESERVED_PROJECT_IDS = [
  'default',
  'new',
  'api',
  'project',
  'projects',
  'org',
  'organization',
  'organizations',
  'account',
  'admin',
  'socket',
  'settings',
  'sign-in',
  'sign-up',
  'status',
  'support',
  'public',
  'branches',
]

/** What is wrong with an ID, in words for the person typing it, or null when it is fine. */
export function projectIdProblem(id: string): string | null {
  if (id.length < PROJECT_ID_MIN_LENGTH) {
    return `The project ID needs at least ${PROJECT_ID_MIN_LENGTH} characters`
  }
  if (id.length > PROJECT_ID_MAX_LENGTH) {
    return `The project ID can have at most ${PROJECT_ID_MAX_LENGTH} characters`
  }
  if (!/^[a-z]/.test(id)) return 'The project ID has to start with a lowercase letter'
  if (!PROJECT_ID_PATTERN.test(id)) {
    return 'Use lowercase letters, numbers and single hyphens, and end with a letter or number'
  }
  if (RESERVED_PROJECT_IDS.includes(id)) return `"${id}" is a word Socket uses itself`
  return null
}

/**
 * Turns what is being typed into the ID field into something that can become an ID. It is
 * gentle on purpose: a hyphen at the end stays, so that the next word can be typed.
 */
export function cleanProjectIdInput(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .slice(0, PROJECT_ID_MAX_LENGTH)
}

/**
 * The ID a project name suggests: "My Shop (EU)" gives "my-shop-eu". Empty when the name has
 * nothing an ID can be made of, such as a name written in another script.
 */
export function suggestProjectId(name: string): string {
  let id = cleanProjectIdInput(name.trim().replace(/[^\p{L}\p{N}]+/gu, '-')).replace(/-+$/, '')
  if (/^[0-9]/.test(id)) id = `p-${id}`
  id = id.slice(0, PROJECT_ID_MAX_LENGTH).replace(/-+$/, '')
  if (id.length < PROJECT_ID_MIN_LENGTH) return ''
  if (RESERVED_PROJECT_IDS.includes(id)) return `${id}-project`
  return id
}

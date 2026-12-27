// The slug of an organization: the part of the dashboard's address that names it
// (`/org/<slug>`). Changing it moves nothing, and the slugs an organization had before keep
// leading to it.
//
// Pure functions, used by the dashboard and by the API.

export const ORGANIZATION_SLUG_MIN_LENGTH = 3
export const ORGANIZATION_SLUG_MAX_LENGTH = 63

const ORGANIZATION_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** What is wrong with a slug, in words for the person typing it, or null when it is fine. */
export function organizationSlugProblem(slug: string): string | null {
  if (slug.length < ORGANIZATION_SLUG_MIN_LENGTH) {
    return `The slug needs at least ${ORGANIZATION_SLUG_MIN_LENGTH} characters`
  }
  if (slug.length > ORGANIZATION_SLUG_MAX_LENGTH) {
    return `The slug can have at most ${ORGANIZATION_SLUG_MAX_LENGTH} characters`
  }
  if (!ORGANIZATION_SLUG_PATTERN.test(slug)) {
    return 'Use lowercase letters, numbers and single hyphens, and end with a letter or number'
  }
  return null
}

/**
 * Turns what is being typed into the slug field into something that can become a slug. It is
 * gentle on purpose: a hyphen at the end stays, so that the next word can be typed.
 */
export function cleanOrganizationSlugInput(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .slice(0, ORGANIZATION_SLUG_MAX_LENGTH)
}

/**
 * The slug an organization name suggests: "Acme Shop (EU)" gives "acme-shop-eu". Empty when the
 * name has nothing a slug can be made of, such as a name written in another script.
 */
export function suggestOrganizationSlug(name: string): string {
  const slug = cleanOrganizationSlugInput(name.trim().replace(/[^\p{L}\p{N}]+/gu, '-')).replace(
    /-+$/,
    ''
  )
  return slug.length < ORGANIZATION_SLUG_MIN_LENGTH ? '' : slug
}

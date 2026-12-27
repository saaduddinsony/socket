export const customDomainKeys = {
  list: (projectRef: string | undefined) => ['projects', projectRef, 'custom-domains'] as const,
  selfHosted: (projectRef: string | undefined) =>
    ['projects', projectRef, 'custom-domain-setup'] as const,
  reverify: (projectRef: string | undefined) =>
    ['projects', projectRef, 'custom-domains', 'reverify'] as const,
}

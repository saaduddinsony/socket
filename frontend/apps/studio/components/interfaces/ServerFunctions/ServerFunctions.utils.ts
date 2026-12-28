import cronstrue from 'cronstrue'

/** The same rule the server applies (lib/api/self-hosted/functions/validate.ts) */
export const SLUG_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/
export const RESERVED_SLUGS = ['new', 'secrets', 'runtime', 'logs', 'status', 'items']
const RESERVED_ENV = /^(SUPABASE_|SOCKET_|SB_|DENO_)/
const FILE_PATH_PART = /^[A-Za-z0-9._@+-]+$/

/** "Send welcome email" becomes "send-welcome-email" */
export function slugFromName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/g, '')
    .slice(0, 63)
  return slug
}

/** Why a name cannot be used, or null when it can */
export function slugProblem(slug: string, taken: string[] = []): string | null {
  if (!slug) return 'Give the function a name'
  if (!SLUG_PATTERN.test(slug)) {
    return 'Start with a letter, then letters, digits, "-" or "_", up to 63 characters'
  }
  if (RESERVED_SLUGS.includes(slug.toLowerCase())) return `"${slug}" is a name Socket uses itself`
  if (taken.includes(slug)) return `There is already a function "${slug}"`
  return null
}

export function filePathProblem(path: string, existing: string[] = []): string | null {
  if (!path) return 'Give the file a name'
  if (path.length > 200) return 'The path is too long'
  if (path.startsWith('/') || path.endsWith('/'))
    return 'Write the path without a leading or trailing "/"'
  const parts = path.split('/')
  if (parts.some((part) => part === '.' || part === '..' || !FILE_PATH_PART.test(part))) {
    return 'Use letters, digits, ".", "_" and "-", and "/" for folders'
  }
  if (existing.includes(path)) return `There is already a file "${path}"`
  return null
}

export function secretNameProblem(name: string): string | null {
  if (!name) return 'Give the secret a name'
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
    return 'Use letters, digits and "_", and do not start with a digit'
  }
  if (RESERVED_ENV.test(name))
    return 'Names starting with SUPABASE_, SOCKET_, SB_ or DENO_ are set by Socket'
  return null
}

/**
 * Reads pasted `.env` text: `NAME=value` lines, `export` in front, quotes around the
 * value, `#` comment lines. Lines that are not a pair are returned as skipped.
 */
export function parseEnvText(text: string): {
  secrets: { name: string; value: string }[]
  skipped: string[]
} {
  const secrets = new Map<string, string>()
  const skipped: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match) {
      skipped.push(line)
      continue
    }
    let value = match[2]
    const quoted = /^(["'])(.*)\1$/.exec(value)
    if (quoted) value = quoted[2]
    // An unquoted value ends at a comment that follows a space
    else value = value.replace(/\s+#.*$/, '')
    if (!value) {
      skipped.push(line)
      continue
    }
    secrets.set(match[1], value)
  }
  return { secrets: [...secrets.entries()].map(([name, value]) => ({ name, value })), skipped }
}

/** Whether pasted text is several `NAME=value` lines and not one value */
export const looksLikeEnvText = (text: string) =>
  /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text) && parseEnvText(text).secrets.length > 0

/** "Every 5 minutes", or null for a line that cannot be read */
export function describeCron(cron: string): string | null {
  const text = cron.trim().replace(/\s+/g, ' ')
  if (text.split(' ').length !== 5) return null
  try {
    return cronstrue.toString(text, { use24HourTimeFormat: true, verbose: false })
  } catch {
    return null
  }
}

export const CRON_PRESETS = [
  { label: 'Every minute', cron: '* * * * *' },
  { label: 'Every 5 minutes', cron: '*/5 * * * *' },
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Every day at 00:00', cron: '0 0 * * *' },
  { label: 'Every Monday at 09:00', cron: '0 9 * * 1' },
]

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return ''
  if (ms < 1000) return `${ms} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

/** Which files differ between what is deployed and what the editor holds */
export function changedFiles(
  deployed: Record<string, string>,
  edited: Record<string, string>
): string[] {
  const paths = new Set([...Object.keys(deployed), ...Object.keys(edited)])
  return [...paths].filter((path) => deployed[path] !== edited[path]).sort()
}

/** Files in the order of a file tree: folders' files after the top-level ones, start file first */
export function sortFilePaths(paths: string[], entrypoint: string): string[] {
  return [...paths].sort((a, b) => {
    if (a === entrypoint) return -1
    if (b === entrypoint) return 1
    const depth = a.split('/').length - b.split('/').length
    return depth !== 0 ? depth : a.localeCompare(b)
  })
}

export function editorLanguage(path: string): 'typescript' | 'json' | 'php' | undefined {
  if (/\.(ts|tsx|js|jsx|mjs|mts)$/.test(path)) return 'typescript'
  if (/\.json$/.test(path)) return 'json'
  if (/\.php$/.test(path)) return 'php'
  return undefined
}

export const isCodeFile = (path: string) => /\.(ts|tsx|js|jsx|mjs|mts|php)$/.test(path)

/** A status code as a badge colour */
export function statusVariant(status: number | null | undefined) {
  if (!status) return 'default' as const
  if (status >= 500) return 'destructive' as const
  if (status >= 400) return 'warning' as const
  return 'success' as const
}

export function curlExample(url: string, slug: string, verifyJwt: boolean): string {
  const lines = [`curl -X POST '${url}/${slug}' \\`]
  if (verifyJwt) lines.push(`  -H 'Authorization: Bearer YOUR_ANON_KEY' \\`)
  lines.push(`  -H 'Content-Type: application/json' \\`, `  -d '{"name":"Socket"}'`)
  return lines.join('\n')
}

export function clientExample(slug: string): string {
  return `const { data, error } = await supabase.functions.invoke('${slug}', {
  body: { name: 'Socket' },
})`
}

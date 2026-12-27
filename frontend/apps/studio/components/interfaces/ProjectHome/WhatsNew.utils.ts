export interface WhatsNewInput {
  /** The version this server runs. */
  current: string | null | undefined
  /** The newest release, as the update check knows it. */
  latest: { version: string; notes: string } | null | undefined
  /** The version this browser last saw running here. Undefined: never been here. */
  seen: string | null | undefined
}

export interface WhatsNewNote {
  version: string
  highlights: string[]
}

const MAX_HIGHLIGHTS = 4

/**
 * The first few changes of a release, as plain sentences. Release notes are
 * Markdown lists; links, pull request numbers and commit hashes are for the
 * full notes, not for a note on the home page.
 */
export function extractHighlights(notes: string, max = MAX_HIGHLIGHTS): string[] {
  return notes
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) =>
      line
        .replace(/^[-*]\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\(\s*#\d+\s*\)/g, '')
        .replace(/\(\s*[0-9a-f]{7,40}\s*\)/g, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0)
    .slice(0, max)
}

/**
 * What to say after an update, or null to say nothing. The note is shown only
 * when this browser has seen an older version here and the notes at hand are
 * for the version now running: a first visit and a server that is behind the
 * newest release both stay quiet.
 */
export function whatsNewFor({ current, latest, seen }: WhatsNewInput): WhatsNewNote | null {
  if (!current || !seen || seen === current) return null
  if (!latest || latest.version !== current) return null
  const highlights = extractHighlights(latest.notes ?? '')
  if (highlights.length === 0) return null
  return { version: current, highlights }
}

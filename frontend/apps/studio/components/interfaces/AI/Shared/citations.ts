import type { Citation } from '@/lib/ai-api'

/**
 * Citation marks in an answer: `[1]`. Each mark can point at its own page, so it is
 * looked up by its number and by how many times that number came before.
 */
export interface CitationMark {
  key: string
  /** 0 for the first `[1]`, 1 for the second. The server lists the pages in this order. */
  nth: number
}

const MARK = /\[(\d+)\]/g
/** Code is shown as it is: a list index in a snippet is not a citation. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/

/** Splits an answer into text and the marks that have a citation. */
export function splitCitationMarks(
  text: string,
  citations: Citation[]
): Array<string | CitationMark> {
  const known = new Set(citations.map((citation) => String(citation.key)))
  const seen = new Map<string, number>()
  const parts: Array<string | CitationMark> = []
  const push = (piece: string) => {
    const last = parts.length - 1
    if (typeof parts[last] === 'string') parts[last] = `${parts[last]}${piece}`
    else if (piece) parts.push(piece)
  }
  text.split(CODE).forEach((segment, index) => {
    const isCode = index % 2 === 1
    let from = 0
    for (const match of segment.matchAll(MARK)) {
      const key = match[1]
      const nth = seen.get(key) ?? 0
      // The server counts every mark, so marks inside code count here too
      seen.set(key, nth + 1)
      if (isCode || !known.has(key)) continue
      push(segment.slice(from, match.index))
      parts.push({ key, nth })
      from = match.index + match[0].length
    }
    push(segment.slice(from))
  })
  return parts
}

const HREF = /^#cite-(\d+)-(\d+)$/

/** The answer as Markdown in which every mark is a link that `parseCitationHref` reads. */
export function citationsAsLinks(text: string, citations: Citation[]): string {
  return splitCitationMarks(text, citations)
    .map((part) => (typeof part === 'string' ? part : `[${part.key}](#cite-${part.key}-${part.nth})`))
    .join('')
}

export function parseCitationHref(href: string | undefined): CitationMark | null {
  const match = HREF.exec(href ?? '')
  return match ? { key: match[1], nth: Number(match[2]) } : null
}

export interface CitedPages {
  /** The one page this mark points at, or null when it is not clear. */
  page: number | null
  /** The pages the cited passage covers. Empty for sources without pages. */
  pages: number[]
}

export function citedPages(citation: Citation, nth = 0): CitedPages {
  const pages = citation.pages ?? (citation.page != null ? [citation.page] : [])
  const mentions = citation.page_mentions
  const page = mentions && nth < mentions.length ? mentions[nth] : citation.page
  return { page: page ?? null, pages }
}

/** "3", "3 to 5", "3, 7 and 9" */
export function formatPages(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  if (sorted.length < 2) return sorted.join('')
  const first = sorted[0]
  const last = sorted[sorted.length - 1]
  if (last - first === sorted.length - 1) return `${first} to ${last}`
  return `${sorted.slice(0, -1).join(', ')} and ${last}`
}

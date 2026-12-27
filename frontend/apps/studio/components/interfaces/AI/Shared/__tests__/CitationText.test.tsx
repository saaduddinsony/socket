import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { citationsAsLinks, citedPages, formatPages, splitCitationMarks } from '../citations'
import { CitationText } from '../CitationText'
import type { Citation } from '@/lib/ai-api'

const state = vi.hoisted(() => ({ renderMarkdown: true }))
vi.mock('@/state/markdown-state', () => ({
  useMarkdownState: () => state,
  markdownState: { initialize: () => {} },
}))
vi.mock('common', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useParams: () => ({ ref: 'default' }),
}))

const CITATIONS: Citation[] = [
  {
    key: '1',
    source_id: 'src-1',
    source_name: 'handbook.pdf',
    text_excerpt: 'Returns within 30 days.',
    page: 4,
    pages: [4, 6],
    page_mentions: [4, 6],
    page_excerpts: { '6': 'Every blender has a warranty of 24 months.' },
  },
  { key: '2', source_id: 'src-2', source_name: 'long.pdf', page: null, pages: [2, 3, 4], page_mentions: [null] },
  { key: '3', source_id: 'src-3', source_name: 'notes.txt' },
]

describe('citation marks', () => {
  it('counts every mark of a number, also in code, and leaves code alone', () => {
    expect(splitCitationMarks('a [1] `x[1]` b [1] [9]', CITATIONS)).toEqual([
      'a ',
      { key: '1', nth: 0 },
      ' `x[1]` b ',
      { key: '1', nth: 2 },
      ' [9]',
    ])
    expect(citationsAsLinks('```\nlist[1]\n```\nyes [2][1]', CITATIONS)).toBe(
      '```\nlist[1]\n```\nyes [2](#cite-2-0)[1](#cite-1-1)'
    )
  })

  it('finds the page of each mention', () => {
    expect(citedPages(CITATIONS[0], 0).page).toBe(4)
    expect(citedPages(CITATIONS[0], 1).page).toBe(6)
    expect(citedPages(CITATIONS[1], 0)).toEqual({ page: null, pages: [2, 3, 4] })
    expect(citedPages(CITATIONS[2], 0)).toEqual({ page: null, pages: [] })
    // An answer of the service before pages were cited
    expect(citedPages({ key: '1', page: 3 }, 0)).toEqual({ page: 3, pages: [3] })
  })

  it('writes ranges the way people read them', () => {
    expect([[], [3], [5, 3, 4], [3, 9, 7]].map(formatPages)).toEqual(['', '3', '3 to 5', '3, 7 and 9'])
  })
})

describe.each([true, false])('CitationText, Markdown %s', (renderMarkdown) => {
  beforeEach(() => {
    state.renderMarkdown = renderMarkdown
  })

  it('shows the page in the badge and links to it', () => {
    render(<CitationText citations={CITATIONS}>{'- **Return** it [1].\n- Warranty [1].'}</CitationText>)
    expect(screen.getByRole('button', { name: 'Citation 1, page 4' }).textContent).toBe('1p. 4')
    fireEvent.click(screen.getByRole('button', { name: 'Citation 1, page 6' }))
    expect(screen.getByText('handbook.pdf')).toBeTruthy()
    expect(screen.getByText('Page 6')).toBeTruthy()
    expect(screen.getByText('Every blender has a warranty of 24 months.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open page 6' }).getAttribute('href')).toBe(
      '/project/default/sources/src-1?page=6'
    )
  })

  it('says so when the page is not clear, and names no page for a text file', () => {
    render(<CitationText citations={CITATIONS}>{'Maybe [2]. Noted [3].'}</CitationText>)
    fireEvent.click(screen.getByRole('button', { name: 'Citation 2' }))
    expect(screen.getByText('Somewhere on pages 2 to 4')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Citation 3' }))
    expect(screen.getByRole('link', { name: 'Open the source' }).getAttribute('href')).toBe(
      '/project/default/sources/src-3'
    )
  })
})

it('keeps a list with marks in one list', () => {
  state.renderMarkdown = true
  const { container } = render(
    <CitationText citations={CITATIONS}>{'- one [1]\n- two [2]\n- three'}</CitationText>
  )
  expect(container.querySelectorAll('ul')).toHaveLength(1)
  expect(container.querySelectorAll('li')).toHaveLength(3)
})

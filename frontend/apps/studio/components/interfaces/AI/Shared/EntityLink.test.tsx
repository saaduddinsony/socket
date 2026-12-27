import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { EntityLink, knowledgeBasePreview } from './EntityLink'

describe('knowledgeBasePreview', () => {
  it('reports indexed sources and chunks', () => {
    expect(
      knowledgeBasePreview({
        source_counts: { indexed: 3, indexing: 0, failed: 0, total: 4 },
        chunk_count: 1200,
      })
    ).toEqual([
      { label: 'Sources indexed', value: '3 of 4' },
      { label: 'Chunks', value: (1200).toLocaleString() },
    ])
  })

  it('adds indexing and failed rows only when there is something to say', () => {
    const labels = knowledgeBasePreview({
      source_counts: { indexed: 1, indexing: 2, failed: 1, total: 4 },
    }).map((row) => row.label)
    expect(labels).toEqual(['Sources indexed', 'Indexing now', 'Failed'])
  })

  it('has no rows without counts', () => {
    expect(knowledgeBasePreview({})).toEqual([])
  })
})

describe('EntityLink', () => {
  it('is a link to the thing it names', () => {
    render(<EntityLink href="/project/abc/knowledge-bases/kb1">Handbook</EntityLink>)
    expect(screen.getByRole('link', { name: 'Handbook' })).toHaveAttribute(
      'href',
      '/project/abc/knowledge-bases/kb1'
    )
  })
})

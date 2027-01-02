import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { DocsButton } from './DocsButton'
import { UpstreamDocsHint } from './UpstreamDocsHint'
import { UPSTREAM_DOCS_HINT } from '@/lib/constants/docs'

describe('UpstreamDocsHint', () => {
  it("says where a link to Supabase's documentation leads, once someone reaches it", () => {
    render(
      <>
        <UpstreamDocsHint />
        <a href="https://supabase.com/docs/guides/auth">Auth guide</a>
        <a href="https://github.com/saaduddinsony/socket#readme">Socket docs</a>
        <a href="https://supabase.com/docs/guides/storage" title="Mine">
          Storage guide
        </a>
      </>
    )

    const auth = screen.getByText('Auth guide')
    expect(auth).not.toHaveAttribute('title')
    fireEvent.pointerOver(auth)
    expect(auth).toHaveAttribute('title', UPSTREAM_DOCS_HINT)

    const own = screen.getByText('Socket docs')
    fireEvent.pointerOver(own)
    expect(own).not.toHaveAttribute('title')

    const storage = screen.getByText('Storage guide')
    fireEvent.focusIn(storage)
    expect(storage).toHaveAttribute('title', 'Mine')
  })
})

describe('DocsButton', () => {
  it("opens Socket's own documentation when no guide is given", () => {
    render(<DocsButton />)
    const link = screen.getByRole('link', { name: 'Docs' })
    expect(link).toHaveAttribute('href', 'https://github.com/saaduddinsony/socket#readme')
    expect(link).not.toHaveAttribute('title')
  })

  it('opens the guide it is given and says so when that is Supabase’s', () => {
    render(<DocsButton href="https://supabase.com/docs/guides/database/extensions" />)
    const link = screen.getByRole('link', { name: 'Docs' })
    expect(link).toHaveAttribute('href', 'https://supabase.com/docs/guides/database/extensions')
    expect(link).toHaveAttribute('title', UPSTREAM_DOCS_HINT)
  })
})

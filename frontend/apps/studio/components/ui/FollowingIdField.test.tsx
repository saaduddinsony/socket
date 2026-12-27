import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { FollowingIdField, nextGhostText } from './FollowingIdField'

const copyToClipboard = vi.fn((_text: string, done?: () => void) => done?.())
vi.mock('ui', async (original) => ({
  ...(await original<typeof import('ui')>()),
  copyToClipboard: (text: string, done?: () => void) => copyToClipboard(text, done),
}))

const Harness = ({ saved }: { saved?: string }) => {
  const [name, setName] = useState('')
  const [typed, setTyped] = useState<string | null>(null)
  const fromName = name.toLowerCase().replace(/\s+/g, '-') || (saved ?? '')
  return (
    <>
      <input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} />
      <FollowingIdField
        id="slug"
        label="Organization slug"
        value={typed ?? fromName}
        savedValue={saved}
        following={typed === null}
        clean={(text) => text.toLowerCase().replace(/\s+/g, '-')}
        onType={setTyped}
        onFollow={() => setTyped(null)}
      />
    </>
  )
}

const shown = () => (document.querySelector('[data-value]') as HTMLElement | null)?.dataset.value
const field = () => document.querySelector('input[name="slug"]') as HTMLInputElement | null

describe('nextGhostText', () => {
  it('types toward the target one character at a time', () => {
    expect(nextGhostText('acm', 'acme-shop')).toBe('acme')
    expect(nextGhostText('acme-shop', 'acme-shop')).toBe('acme-shop')
  })

  it('takes away what is wrong before typing on', () => {
    expect(nextGhostText('acme-shop', 'acme-store')).toBe('acme-sho')
    expect(nextGhostText('acme-s', 'acme-store')).toBe('acme-st')
    expect(nextGhostText('default', '')).toBe('defaul')
  })

  it('takes bigger steps without overshooting', () => {
    expect(nextGhostText('', 'ab', 3)).toBe('ab')
    expect(nextGhostText('acme-shop', 'acme-x', 3)).toBe('acme-s')
    expect(nextGhostText('acme-shop', 'acme-shx', 3)).toBe('acme-sh')
  })
})

describe('FollowingIdField', () => {
  it('follows the name as text, with Copy and no field', () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Acme Shop' } })
    expect(shown()).toBe('acme-shop')
    expect(field()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Copy organization slug' }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('acme-shop', expect.any(Function))
    expect(screen.getByText('Copied')).toBeInTheDocument()
  })

  it('becomes a field on a click, stops following, and follows again when asked', () => {
    render(<Harness />)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Acme Shop' } })
    fireEvent.click(screen.getByRole('button', { name: 'Edit organization slug' }))
    expect(field()?.value).toBe('acme-shop')
    expect(field()).toHaveFocus()

    fireEvent.change(field()!, { target: { value: 'My Team' } })
    expect(field()?.value).toBe('my-team')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Other' } })
    expect(field()?.value).toBe('my-team')

    fireEvent.click(screen.getByRole('button', { name: /follow the name again/i }))
    expect(field()).toBeNull()
    expect(shown()).toBe('other')
  })

  it('copies the saved value and says so while a new one is not saved', () => {
    render(<Harness saved="first-team" />)
    expect(screen.queryByText(/Not saved yet/i)).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Acme' } })
    expect(shown()).toBe('acme')
    expect(screen.getByText(/Not saved yet/i)).toHaveTextContent('first-team')
    fireEvent.click(screen.getByRole('button', { name: /Copy the saved organization slug/i }))
    expect(copyToClipboard).toHaveBeenLastCalledWith('first-team', expect.any(Function))
  })

  it('offers only Copy when it cannot be edited', () => {
    render(
      <FollowingIdField
        id="slug"
        label="Organization slug"
        value="acme"
        following
        readOnly
        clean={(text) => text}
        onType={() => {}}
        onFollow={() => {}}
      />
    )
    expect(screen.queryByRole('button', { name: /Edit organization slug/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Copy organization slug' })).toBeInTheDocument()
  })
})

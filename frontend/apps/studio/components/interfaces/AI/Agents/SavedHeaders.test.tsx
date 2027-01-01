import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SavedHeaders } from './SavedHeaders'

const SET = '__SOCKET_SECRET_SET__'

describe('SavedHeaders', () => {
  it('names the headers and never shows what the service sends for a value', () => {
    const { container } = render(<SavedHeaders headers={{ 'x-auth': SET }} onSave={vi.fn()} />)
    expect(screen.getByText('Headers set: x-auth')).toBeTruthy()
    fireEvent.click(screen.getByText('Change headers'))
    expect(screen.getByLabelText<HTMLInputElement>('x-auth').value).toBe('')
    expect(container.innerHTML).not.toContain(SET)
  })

  it('keeps what was not typed again, replaces what was, and leaves out what was removed', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(<SavedHeaders headers={{ a: SET, b: SET, c: SET }} onSave={onSave} />)
    fireEvent.click(screen.getByText('Change headers'))
    fireEvent.change(screen.getByLabelText('b'), { target: { value: 'new' } })
    fireEvent.click(screen.getAllByText('Remove')[2])
    fireEvent.click(screen.getByText('Save headers'))
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ a: SET, b: 'new' }))
    await waitFor(() => expect(screen.getByText('Change headers')).toBeTruthy())
  })

  it('asks for headers that can no longer be read', () => {
    render(<SavedHeaders headers={{}} unreadable onSave={vi.fn()} />)
    expect(screen.getByRole('alert').textContent).toContain('Enter them again')
    expect(screen.getByText('Enter headers')).toBeTruthy()
  })

  it('keeps the form open when saving fails', async () => {
    render(<SavedHeaders headers={{ a: SET }} onSave={vi.fn().mockRejectedValue(new Error())} />)
    fireEvent.click(screen.getByText('Change headers'))
    fireEvent.click(screen.getByText('Save headers'))
    await waitFor(() => expect(screen.getByText('Save headers')).toBeTruthy())
  })

  it('is empty where there is nothing to show or change', () => {
    expect(render(<SavedHeaders headers={null} />).container.innerHTML).toBe('')
  })
})

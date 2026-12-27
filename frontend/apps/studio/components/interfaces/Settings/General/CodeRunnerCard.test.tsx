import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CodeRunnerCard, codeRunnerText } from './CodeRunnerCard'
import { render } from '@/tests/helpers'

const query = vi.fn()
const mutate = vi.fn()
vi.mock('@/data/projects/code-runner-query', () => ({
  useCodeRunnerQuery: () => query(),
  useCodeRunnerMutation: () => ({ mutate, isPending: false }),
}))

const off = {
  available: true,
  reason: null,
  enabled: false,
  state: 'off',
  step: null,
  error: null,
  aiOutdated: false,
  limits: { seconds: 30, memoryMb: 640, atOnce: 1, perHour: 200 },
} as const

describe('CodeRunnerCard', () => {
  beforeEach(() => mutate.mockReset())

  it('is off, and says what it means before it is switched on', async () => {
    query.mockReturnValue({ data: off })
    render(<CodeRunnerCard projectRef="default" />)
    expect(screen.getByText('Off')).toBeTruthy()
    fireEvent.click(screen.getByRole('switch'))
    expect(mutate).not.toHaveBeenCalled()
    expect(await screen.findByText(/No sandbox is perfect/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Switch on' }))
    expect(mutate).toHaveBeenCalledWith(true, expect.anything())
  })

  it('is switched off without a question', () => {
    query.mockReturnValue({ data: { ...off, enabled: true, state: 'running' } })
    render(<CodeRunnerCard projectRef="default" />)
    fireEvent.click(screen.getByRole('switch'))
    expect(mutate).toHaveBeenCalledWith(false, expect.anything())
  })

  it('says why a project can\'t have one, and why it did not start', () => {
    query.mockReturnValue({
      data: { ...off, available: false, reason: 'Switch on the AI service of this project first.' },
    })
    const { unmount } = render(<CodeRunnerCard projectRef="shop" />)
    expect(screen.getByText('Switch on the AI service of this project first.')).toBeTruthy()
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true)
    unmount()
    query.mockReturnValue({ data: { ...off, state: 'failed', error: 'no such image' } })
    render(<CodeRunnerCard projectRef="shop" />)
    expect(screen.getByText(/no such image/)).toBeTruthy()
  })

  it('never calls a runner that does not answer running', () => {
    expect(codeRunnerText({ ...off, enabled: true, state: 'unhealthy' })).toBe('Not answering')
    expect(codeRunnerText({ ...off, enabled: true, state: 'stopped' })).toBe('Stopped')
  })
})

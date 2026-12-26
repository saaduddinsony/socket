import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PauseStackProjectPanel } from './PauseStackProjectPanel'
import { render } from '@/tests/helpers'

const pause = vi.fn()
let project: Record<string, unknown> | undefined

vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: project }),
}))
vi.mock('@/data/projects/project-pause-mutation', () => ({
  useProjectPauseMutation: () => ({ mutate: pause, isPending: false }),
}))
vi.mock('@/data/projects/project-detail-query', () => ({
  useSetProjectStatus: () => ({ setProjectStatus: vi.fn() }),
}))
vi.mock('next/router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

describe('PauseStackProjectPanel', () => {
  beforeEach(() => pause.mockClear())

  it('is not offered for the default project or a project of the old kind', () => {
    project = { ref: 'default', status: 'ACTIVE_HEALTHY' }
    const { container } = render(<PauseStackProjectPanel />)
    expect(container).toBeEmptyDOMElement()
  })

  it('is not offered while the project is not running', () => {
    project = { ref: 'abcdefghij', status: 'INACTIVE', stack_kind: 'stack' }
    const { container } = render(<PauseStackProjectPanel />)
    expect(container).toBeEmptyDOMElement()
  })

  it('pauses a running project with a stack of its own, after a confirmation', async () => {
    project = { ref: 'abcdefghij', status: 'ACTIVE_HEALTHY', stack_kind: 'stack' }
    render(<PauseStackProjectPanel />)

    fireEvent.click(screen.getByRole('button', { name: 'Pause project' }))
    expect(pause).not.toHaveBeenCalled()
    expect(await screen.findByText('Pause this project?')).toBeInTheDocument()

    const buttons = screen.getAllByRole('button', { name: 'Pause project' })
    fireEvent.click(buttons[buttons.length - 1])
    expect(pause).toHaveBeenCalledWith({ ref: 'abcdefghij' })
  })
})

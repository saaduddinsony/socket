import { fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  memoryText,
  partsText,
  ProjectServicesPanel,
  stateText,
  updateNotice,
} from './ProjectServicesPanel'
import { render } from '@/tests/helpers'

const change = vi.fn()
const update = vi.fn()
let project: Record<string, unknown> | undefined
let answer: Record<string, unknown> | undefined

vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: project }),
}))
vi.mock('@/data/projects/project-services-query', () => ({
  isServicesWorking: (data?: { job?: { state: string } | null }) => data?.job?.state === 'running',
  useProjectServicesQuery: () => ({ data: answer, isPending: !answer, isError: false }),
  useProjectServicesMutation: () => ({ mutate: change, isPending: false }),
  useProjectStackUpdateMutation: () => ({ mutate: update, isPending: false }),
}))

const service = (name: string, label: string, memoryMb: number, more = {}) => ({
  name,
  label,
  description: `${label} description`,
  memoryMb,
  available: true,
  missing: [],
  enabled: false,
  state: 'off',
  ...more,
})

const stackAnswer = (more: Record<string, object> = {}) => ({
  ref: 'abcdefghij',
  ownStack: true,
  job: null,
  services: [
    service('realtime', 'Realtime', 0, { enabled: true, state: 'running', ...more.realtime }),
    service('images', 'Image resizing', 20, more.images),
    service('ai', 'AI', 1000, more.ai),
  ],
})

describe('ProjectServicesPanel', () => {
  beforeEach(() => {
    change.mockClear()
    update.mockClear()
    project = { ref: 'abcdefghij', status: 'ACTIVE_HEALTHY', stack_kind: 'stack' }
    answer = stackAnswer()
  })

  it('says what each service costs in words a person can weigh', () => {
    expect(memoryText(0)).toBe('No extra memory')
    expect(memoryText(20)).toBe('About 20 MB of memory')
    expect(memoryText(1000)).toBe('About 1 GB of memory')
    expect(memoryText(1500)).toBe('About 1.5 GB of memory')
  })

  it('never calls a service running that is not', () => {
    const base = stackAnswer().services[2]
    expect(stateText({ ...base, enabled: true, state: 'running' }, false)).toBe('Running')
    expect(stateText({ ...base, enabled: true, state: 'starting' }, false)).toBe('Starting')
    expect(stateText({ ...base, enabled: true, state: 'unhealthy' }, false)).toBe('Not answering')
    expect(stateText({ ...base, enabled: true, state: 'off' }, false)).toBe('Not answering')
    expect(stateText({ ...base, enabled: true, state: 'off' }, true)).toBe('Starting')
    expect(stateText({ ...base, enabled: false, state: 'off' }, false)).toBe('Off')
    expect(stateText({ ...base, available: false }, false)).toBe('Not on this server')
  })

  it('shows nothing for a project that is paused', () => {
    project = { ref: 'abcdefghij', status: 'INACTIVE', stack_kind: 'stack' }
    const { container } = render(<ProjectServicesPanel />)
    expect(container).toBeEmptyDOMElement()
  })

  it('lists the services of the default project without switches', () => {
    project = { ref: 'default', status: 'ACTIVE_HEALTHY' }
    answer = { ...stackAnswer(), ownStack: false }
    render(<ProjectServicesPanel />)
    expect(screen.getByText('AI')).toBeInTheDocument()
    expect(screen.getByText(/part of the server itself/)).toBeInTheDocument()
    expect(screen.queryAllByRole('switch')).toHaveLength(0)
  })

  it('switches a light service at once', () => {
    render(<ProjectServicesPanel />)
    fireEvent.click(screen.getByRole('switch', { name: 'Image resizing for this project' }))
    expect(change).toHaveBeenCalledWith({ images: true }, expect.anything())
  })

  it('asks before switching on a service that takes a lot of memory', async () => {
    render(<ProjectServicesPanel />)
    fireEvent.click(screen.getByRole('switch', { name: 'AI for this project' }))
    expect(change).not.toHaveBeenCalled()
    expect(await screen.findByText('Switch on AI?')).toBeInTheDocument()
    expect(screen.getByText(/About 1 GB of memory will be taken/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Switch on' }))
    expect(change).toHaveBeenCalledWith({ ai: true }, expect.anything())
  })

  it('switches off without asking, because nothing stored is removed', () => {
    render(<ProjectServicesPanel />)
    fireEvent.click(screen.getByRole('switch', { name: 'Realtime for this project' }))
    expect(change).toHaveBeenCalledWith({ realtime: false }, expect.anything())
  })

  it('holds every switch while a change is being made, and shows the step', () => {
    answer = { ...stackAnswer(), job: { state: 'running', step: 'Starting AI' } }
    render(<ProjectServicesPanel />)
    for (const item of screen.getAllByRole('switch')) expect(item).toBeDisabled()
    expect(screen.getByText('Starting AI…')).toBeInTheDocument()
  })

  it('says so when the last change failed', () => {
    answer = { ...stackAnswer(), job: { state: 'failed', step: 'Starting AI', error: 'no room' } }
    render(<ProjectServicesPanel />)
    expect(screen.getByText(/did not finish: no room/)).toBeInTheDocument()
  })

  it('does not offer a service this server cannot run', () => {
    answer = stackAnswer({ ai: { available: false, missing: ['project-api'] } })
    render(<ProjectServicesPanel />)
    expect(screen.getByRole('switch', { name: 'AI for this project' })).toBeDisabled()
    expect(screen.getByText(/compose file has no project-api service/)).toBeInTheDocument()
  })

  it('says that an older server has no switches yet', () => {
    answer = { ref: 'abcdefghij', ownStack: true, job: null, services: [] }
    render(<ProjectServicesPanel />)
    expect(screen.getByText(/Update Socket to get them/)).toBeInTheDocument()
  })

  it('names the parts that run an older version in plain words', () => {
    expect(partsText(['auth'])).toBe('Auth')
    expect(partsText(['auth', 'storage'])).toBe('Auth and Storage')
    expect(partsText(['db', 'auth', 'rest'])).toBe('Database, Auth and Data API')
    expect(updateNotice({ outdated: [], updateJob: null })).toBeNull()
    expect(updateNotice({ outdated: ['auth'], updateJob: null })?.text).toMatch(
      /^Auth of this project runs an older version than this server\. Updating backs up/
    )
    expect(
      updateNotice({ outdated: ['auth'], updateJob: { state: 'failed', step: '', error: 'boom' } })
    ).toMatchObject({ tone: 'failed', text: expect.stringContaining('boom') })
    // A finished update of a project that is current leaves nothing to say
    expect(updateNotice({ outdated: [], updateJob: { state: 'done', step: 'Updated auth' } })).toBeNull()
  })

  it('says nothing about versions while the project runs the server\'s versions', () => {
    answer = { ...stackAnswer(), outdated: [], updateJob: null }
    render(<ProjectServicesPanel />)
    expect(screen.queryByRole('button', { name: 'Update services' })).toBeNull()
  })

  it('offers to update a project that runs older versions, and starts it on a press', () => {
    answer = { ...stackAnswer(), outdated: ['auth', 'storage'], updateJob: null }
    render(<ProjectServicesPanel />)
    expect(screen.getByText(/Auth and Storage of this project run an older version/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update services' }))
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('shows the step while an update runs, without a button', () => {
    answer = {
      ...stackAnswer(),
      outdated: ['auth'],
      updateJob: { state: 'running', step: 'Updating auth' },
    }
    render(<ProjectServicesPanel />)
    expect(screen.getByText('Updating this project: Updating auth')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Update services' })).toBeNull()
  })
})

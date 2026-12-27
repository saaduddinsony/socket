import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectCopilotPanel } from '../ProjectCopilotPanel'
import {
  projectCopilotApi,
  ProjectCopilotError,
  type ProjectCopilotChange,
  type ProjectCopilotSettings,
  streamProjectCopilotChat,
} from '@/lib/ai-api'

vi.mock('common', async (original) => ({
  ...(await original<typeof import('common')>()),
  useParams: () => ({ ref: 'default' }),
}))
vi.mock('@/data/auth/session-access-token-query', () => ({
  useSessionAccessTokenQuery: () => ({ data: 'token' }),
}))
vi.mock('@/state/sidebar-manager-state', () => ({
  useSidebarManagerSnapshot: () => ({ closeSidebar: vi.fn() }),
}))
vi.mock('../CopilotAvatarSlot', () => ({ CopilotAvatarSlot: () => null }))
vi.mock('@/lib/ai-api', async (original) => {
  const actual = await original<typeof import('@/lib/ai-api')>()
  return {
    ...actual,
    hasAiAuth: () => true,
    streamProjectCopilotChat: vi.fn(),
    projectCopilotApi: Object.fromEntries(
      Object.keys(actual.projectCopilotApi).map((name) => [name, vi.fn()])
    ),
  }
})

const api = vi.mocked(projectCopilotApi)
const ask = vi.mocked(streamProjectCopilotChat)
const settings: ProjectCopilotSettings = {
  model: 'auto',
  read_rows: false,
  models: [{ id: 'm', label: 'Model One', available: true }],
  auto: 'm',
  problem: null,
}
const change: ProjectCopilotChange = {
  id: 'c',
  message_id: 'a',
  title: 'New table',
  explanation: '',
  sql: 'create table t (id int)',
  removes: false,
  status: 'waiting',
  result: null,
  created_at: '',
  decided_at: null,
}
const message = (
  id: string,
  role: 'user' | 'assistant',
  content: string,
  changes = [] as any[]
) => ({
  id,
  session_id: 's',
  role,
  content,
  guide_event: null,
  created_at: '',
  changes,
})

const show = async () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectCopilotPanel />
    </QueryClientProvider>
  )
  await screen.findByPlaceholderText(/Ask about your project/)
}
const send = (text: string) =>
  userEvent.type(screen.getByLabelText('Message Project Copilot'), `${text}{Enter}`)

beforeEach(() => {
  vi.resetAllMocks()
  Element.prototype.scrollIntoView = vi.fn()
  api.getSession.mockResolvedValue({ session: { id: 's', created_at: '', updated_at: '' } })
  api.getMessages.mockResolvedValue({ messages: [] })
  api.getSettings.mockResolvedValue(settings)
})

describe('ProjectCopilotPanel', () => {
  it('says before the first question that a model is missing, and where to add a key', async () => {
    api.getSettings.mockResolvedValue({ ...settings, auto: null })
    await show()
    expect(await screen.findByText(/Copilot needs an AI model/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open LLM provider keys' })).toHaveAttribute(
      'href',
      '/project/default/settings/llm-keys'
    )
  })

  it('gives a refused question back, with the reason', async () => {
    ask.mockRejectedValue(new ProjectCopilotError('The provider refused the key.', 'key_refused'))
    await show()
    await send('list tables')
    expect(await screen.findByText('The provider refused the key.')).toBeInTheDocument()
    expect(screen.getByLabelText('Message Project Copilot')).toHaveValue('list tables')
  })

  it('shows an answer while it is written, and runs a change only on the press', async () => {
    let finish = () => {}
    ask.mockImplementation(async (_token, _ref, _session, _body, onEvent) => {
      onEvent({ event: 'tool', label: 'Looking at your tables…' })
      onEvent({ event: 'change', change })
      onEvent({ event: 'delta', text: 'Here is a table.' })
      await new Promise<void>((resolve) => (finish = resolve))
    })
    await show()
    await send('add a table')
    expect(await screen.findByText('Here is a table.')).toBeInTheDocument()
    // Not before the answer is whole
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled()

    api.getMessages.mockResolvedValue({
      messages: [
        message('q', 'user', 'add a table'),
        message('a', 'assistant', 'Here is a table.', [change]),
      ],
    })
    finish()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled())
    expect(api.decide).not.toHaveBeenCalled()
    api.decide.mockResolvedValue({
      change: { ...change, status: 'done', result: { rowCount: 0, rows: [] } },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Run' }))
    expect(api.decide).toHaveBeenCalledWith('token', 'default', 'c', 'run')
    expect(await screen.findByText('Done. It returned no rows.')).toBeInTheDocument()
  })

  it('keeps what was written when it is stopped', async () => {
    ask.mockImplementation(async (_token, _ref, _session, _body, onEvent, options) => {
      onEvent({ event: 'delta', text: 'Half an' })
      await new Promise((_, reject) =>
        options!.signal!.addEventListener('abort', () =>
          reject(new DOMException('stopped', 'AbortError'))
        )
      )
    })
    await show()
    await send('hello')
    await screen.findByText('Half an')
    await userEvent.click(screen.getByRole('button', { name: 'Stop the answer' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument()
    )
    expect(screen.getByText('Half an')).toBeInTheDocument()
    expect(screen.getByText('hello')).toBeInTheDocument()
  })
})

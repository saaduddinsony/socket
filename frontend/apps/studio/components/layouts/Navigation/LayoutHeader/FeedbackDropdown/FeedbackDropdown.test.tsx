import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const flags = vi.hoisted(() => ({ isPlatform: false, issueUrl: null as string | null }))

vi.mock('common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('common')>()),
  get IS_PLATFORM() {
    return flags.isPlatform
  },
}))
vi.mock('@/lib/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/constants')>()),
  get SOCKET_NEW_ISSUE_URL() {
    return flags.issueUrl
  },
}))
vi.mock('next/router', () => ({ useRouter: () => ({ query: { ref: 'default' } }) }))
vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: undefined }),
}))
vi.mock('@/hooks/misc/useSelectedOrganization', () => ({
  useSelectedOrganizationQuery: () => ({ data: undefined }),
}))
vi.mock('@/state/ai-assistant-state', () => ({
  useAiAssistantStateSnapshot: () => ({ newChat: vi.fn() }),
}))
vi.mock('@/state/sidebar-manager-state', () => ({
  useSidebarManagerSnapshot: () => ({ openSidebar: vi.fn() }),
}))
vi.mock('./FeedbackWidget', () => ({ FeedbackWidget: () => null }))

import { FeedbackDropdown } from './FeedbackDropdown'

describe('FeedbackDropdown', () => {
  beforeEach(() => {
    flags.isPlatform = false
    flags.issueUrl = null
  })

  it('is hidden on a self-hosted server while feedback has nowhere to go', () => {
    render(<FeedbackDropdown />)
    expect(screen.queryByText('Feedback')).toBeNull()
  })

  it('shows once there is an address to send feedback to', () => {
    flags.issueUrl = 'https://example.com/issues/new'
    render(<FeedbackDropdown />)
    expect(screen.getByText('Feedback')).toBeTruthy()
  })
})

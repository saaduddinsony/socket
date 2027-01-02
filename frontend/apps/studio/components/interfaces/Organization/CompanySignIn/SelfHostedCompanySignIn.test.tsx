import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render } from '@/tests/helpers'

// The signed-in person's role, flipped per test. ROLE.OWNER === 1.
const mock = vi.hoisted(() => ({
  role: 1 as number | undefined,
  status: {} as Record<string, unknown>,
}))

vi.mock('common', () => ({
  useParams: () => ({ slug: 'default-org-slug' }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

vi.mock('@/data/self-hosted-team/team', () => ({
  useRoleIn: () => mock.role,
  teamFetch: vi.fn(async (path: string) => {
    if (path === '/self-hosted/company-sign-in') return mock.status
    throw new Error(`unexpected path ${path}`)
  }),
}))

import { SelfHostedCompanySignIn } from './SelfHostedCompanySignIn'
import { teamFetch } from '@/data/self-hosted-team/team'

const notConfigured = {
  configured: false,
  issuer: null,
  clientId: null,
  orgClaim: null,
  needsOrg: false,
  domainRules: [],
}

const configured = {
  configured: true,
  issuer: 'https://login.acme.com',
  clientId: 'abc123',
  orgClaim: null,
  needsOrg: false,
  domainRules: [{ domain: 'acme.com', role: 'developer' }],
}

describe('SelfHostedCompanySignIn', () => {
  beforeEach(() => {
    mock.role = 1
    mock.status = notConfigured
  })

  it('tells a non-owner it is owners only and shows no form', async () => {
    mock.role = 3 // developer
    render(<SelfHostedCompanySignIn />)
    expect(await screen.findByText('Owners only')).toBeInTheDocument()
    expect(screen.queryByText('Connect provider')).not.toBeInTheDocument()
  })

  it('offers an owner the connect form when nothing is set up', async () => {
    mock.status = notConfigured
    render(<SelfHostedCompanySignIn />)
    expect(await screen.findByText('Connect provider')).toBeInTheDocument()
    expect(screen.getByText('Not set up')).toBeInTheDocument()
    // No domain-rules section until a provider is connected
    expect(screen.queryByText('Domain rules')).not.toBeInTheDocument()
  })

  it('shows the connected provider, its domain rule, and the try-it control', async () => {
    mock.status = configured
    render(<SelfHostedCompanySignIn />)
    expect(await screen.findByText('Connected')).toBeInTheDocument()
    expect(screen.getByText('https://login.acme.com')).toBeInTheDocument()
    expect(screen.getByText('Domain rules')).toBeInTheDocument()
    expect(screen.getByText('acme.com')).toBeInTheDocument()
    expect(screen.getByText('Try it')).toBeInTheDocument()
    expect(screen.getByText('Disconnect')).toBeInTheDocument()
    // The replace form is still available, labelled for an existing provider
    expect(screen.getByText('Replace provider')).toBeInTheDocument()
    // Where the server has no such choice, the page offers none
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('shows an owner which account wants to open a login, and sends the choice', async () => {
    const one = { login: 'u1', account: 'mark', email: 'ivy@acme.com', name: 'Noah New', at: '2027-01-01T10:00:00Z' }
    mock.status = { ...configured, waiting: [one] }
    render(<SelfHostedCompanySignIn />)
    expect(await screen.findByText('ivy@acme.com')).toBeInTheDocument()
    expect(screen.getByText(/now used by Noah New/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Let in' }))
    await waitFor(() =>
      expect(vi.mocked(teamFetch)).toHaveBeenCalledWith('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action: 'let-in', login: 'u1', account: 'mark' }),
      })
    )
  })

  it("lets an owner choose whether the provider opens owners' and administrators' logins", async () => {
    mock.status = { ...configured, ownerLogins: false }
    render(<SelfHostedCompanySignIn />)
    const choice = await screen.findByRole('switch', { name: /may open owners' and administrators' logins/ })
    expect(choice).not.toBeChecked()
    fireEvent.click(choice)
    await waitFor(() =>
      expect(vi.mocked(teamFetch)).toHaveBeenCalledWith('/self-hosted/company-sign-in', {
        method: 'POST',
        body: JSON.stringify({ action: 'owner-logins', allow: true }),
      })
    )
  })
})

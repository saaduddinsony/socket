import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import dayjs from 'dayjs'
import { Copy, MoreVertical, UserPlus } from 'lucide-react'
import { FormEvent, useState } from 'react'
import { toast } from 'sonner'
import {
  Badge,
  Button,
  copyToClipboard,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'

import { teamFetch, useSignedInPerson } from '@/data/self-hosted-team/team'
import { ROLE, ROLE_DESCRIPTIONS, ROLE_NAMES, type Role } from '@/lib/api/self-hosted/team/roles'
import { BASE_PATH } from '@/lib/constants'

type Member = {
  id: number
  gotrue_id: string
  primary_email: string
  username: string
  role_ids: number[]
  mfa_enabled: boolean
  has_login: boolean
  is_server_login: boolean
  last_sign_in_at: string | null
}

type Invitation = {
  id: number
  invited_email: string
  role_id: number
  token: string | null
  expires_at: string
  resets_password: boolean
}

type SignInLink = { email: string; url: string; kind: 'invitation' | 'password' }

const ROLES = [ROLE.OWNER, ROLE.ADMINISTRATOR, ROLE.DEVELOPER, ROLE.READ_ONLY] as Role[]

const linkOf = (slug: string, token: string) =>
  `${window.location.origin}${BASE_PATH}/join?slug=${encodeURIComponent(slug)}&token=${token}`

/**
 * The Team page of a self-hosted Socket dashboard: who can sign in, with which role, and the
 * links that let new people in. The server checks every rule again; this page only leaves out
 * what the signed-in person's role cannot do.
 */
export const SelfHostedTeam = () => {
  const { slug } = useParams()
  const queryClient = useQueryClient()
  const { data: me } = useSignedInPerson()

  const membersKey = ['self-hosted', 'team', slug, 'members']
  const invitationsKey = ['self-hosted', 'team', slug, 'invitations']
  const base = `/platform/organizations/${slug}/members`

  const {
    data: members,
    error: membersError,
    isPending,
  } = useQuery<Member[]>({
    queryKey: membersKey,
    queryFn: () => teamFetch(base),
    enabled: !!slug,
  })
  const myRole = me?.organizations.find((organization) => organization.slug === slug)?.role_id
  const canManage = myRole !== undefined && myRole <= ROLE.ADMINISTRATOR
  // The server gives the waiting links to owners and administrators only
  const { data: invitations } = useQuery<{ invitations: Invitation[] }>({
    queryKey: invitationsKey,
    queryFn: () => teamFetch(`${base}/invitations`),
    enabled: !!slug && canManage,
  })
  /** Roles this person may give: none above their own */
  const givableRoles = ROLES.filter((role) => myRole !== undefined && myRole <= role)

  const [isInviting, setIsInviting] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<string>(String(ROLE.DEVELOPER))
  const [link, setLink] = useState<SignInLink>()
  const [toRemove, setToRemove] = useState<Member>()

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: membersKey })
    queryClient.invalidateQueries({ queryKey: invitationsKey })
  }
  const onError = (error: Error) => toast.error(error.message)

  const invite = useMutation({
    mutationFn: () =>
      teamFetch<Invitation>(`${base}/invitations`, {
        method: 'POST',
        body: JSON.stringify({ email: inviteEmail, role_id: Number(inviteRole) }),
      }),
    onSuccess: (invitation) => {
      setIsInviting(false)
      setInviteEmail('')
      setLink({
        email: invitation.invited_email,
        url: linkOf(slug as string, invitation.token as string),
        kind: 'invitation',
      })
      refresh()
    },
    onError,
  })

  const revoke = useMutation({
    mutationFn: (id: number) => teamFetch(`${base}/invitations/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('The link no longer works')
      refresh()
    },
    onError,
  })

  const changeRole = useMutation({
    mutationFn: ({ member, role }: { member: Member; role: number }) =>
      teamFetch(`${base}/${member.gotrue_id}`, {
        method: 'PATCH',
        body: JSON.stringify({ role_id: role }),
      }),
    onSuccess: (_data, { member, role }) => {
      toast.success(`${member.primary_email} is now ${ROLE_NAMES[role as Role]}`)
      refresh()
    },
    onError,
  })

  const remove = useMutation({
    mutationFn: (member: Member) => teamFetch(`${base}/${member.gotrue_id}`, { method: 'DELETE' }),
    onSuccess: (_data, member) => {
      setToRemove(undefined)
      if (member.gotrue_id === me?.id) {
        window.location.assign(`${BASE_PATH}/`)
        return
      }
      toast.success(`${member.primary_email} was removed and is signed out`)
      refresh()
    },
    onError,
  })

  const resetTwoStep = useMutation({
    mutationFn: (member: Member) =>
      teamFetch(`${base}/${member.gotrue_id}`, {
        method: 'POST',
        body: JSON.stringify({ action: 'reset_two_step' }),
      }),
    onSuccess: (_data, member) => {
      toast.success(`Two-step sign-in is off for ${member.primary_email}`)
      refresh()
    },
    onError,
  })

  const passwordLink = useMutation({
    mutationFn: (member: Member) =>
      teamFetch<{ token: string; invited_email: string }>(`${base}/${member.gotrue_id}`, {
        method: 'POST',
        body: JSON.stringify({ action: 'password_link' }),
      }),
    onSuccess: (result) => {
      setLink({
        email: result.invited_email,
        url: linkOf(slug as string, result.token),
        kind: 'password',
      })
      refresh()
    },
    onError,
  })

  const copy = (text: string) => copyToClipboard(text, () => toast.success('Link copied'))

  const onInvite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!invite.isPending) invite.mutate()
  }

  /** A person may manage members whose role is not above their own, and never the server login */
  const canManageMember = (member: Member) =>
    canManage && !member.is_server_login && (myRole as number) <= member.role_ids[0]

  return (
    <div className="flex flex-col gap-8 pb-16">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-foreground-light">
          Everyone here signs in with their own email address and password.
        </p>
        {canManage && (
          <Button
            type="primary"
            className="rounded-full"
            icon={<UserPlus size={14} />}
            onClick={() => setIsInviting(true)}
          >
            Invite a member
          </Button>
        )}
      </div>

      {membersError && (
        <Admonition type="warning" title="The members could not be loaded">
          {(membersError as Error).message}
        </Admonition>
      )}

      <div className="overflow-hidden rounded-[24px] border border-default bg-surface-100">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <thead className="border-b border-default text-xs text-foreground-lighter">
              <tr>
                <th className="px-5 py-3 font-normal">Member</th>
                <th className="px-5 py-3 font-normal">Role</th>
                <th className="px-5 py-3 font-normal">Two-step sign-in</th>
                <th className="px-5 py-3 font-normal">Last sign-in</th>
                <th className="w-12 px-5 py-3" />
              </tr>
            </thead>
            <tbody>
              {isPending && (
                <tr>
                  <td colSpan={5} className="px-5 py-6 text-foreground-light">
                    Loading…
                  </td>
                </tr>
              )}
              {(members ?? []).map((member) => {
                const role = member.role_ids[0] as Role
                const isMe = member.gotrue_id === me?.id
                const manageable = canManageMember(member)
                return (
                  <tr key={member.id} className="border-b border-default last:border-b-0">
                    <td className="px-5 py-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-foreground">{member.primary_email}</span>
                        {isMe && <Badge>You</Badge>}
                        {member.is_server_login && <Badge>Server login</Badge>}
                        {!member.has_login && <Badge variant="warning">No login</Badge>}
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      {manageable && !isMe && member.has_login ? (
                        <Select_Shadcn_
                          value={String(role)}
                          onValueChange={(value) =>
                            changeRole.mutate({ member, role: Number(value) })
                          }
                        >
                          <SelectTrigger_Shadcn_
                            size="tiny"
                            className="w-40"
                            aria-label={`Role of ${member.primary_email}`}
                          >
                            <SelectValue_Shadcn_ />
                          </SelectTrigger_Shadcn_>
                          <SelectContent_Shadcn_>
                            {ROLES.map((option) => (
                              <SelectItem_Shadcn_
                                key={option}
                                value={String(option)}
                                disabled={!givableRoles.includes(option)}
                              >
                                {ROLE_NAMES[option]}
                              </SelectItem_Shadcn_>
                            ))}
                          </SelectContent_Shadcn_>
                        </Select_Shadcn_>
                      ) : (
                        <span className="text-foreground-light">{ROLE_NAMES[role] ?? '—'}</span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-foreground-light">
                      {!member.has_login ? '—' : member.mfa_enabled ? 'On' : 'Off'}
                    </td>
                    <td className="px-5 py-4 text-foreground-light">
                      {member.last_sign_in_at
                        ? dayjs(member.last_sign_in_at).format('DD MMM YYYY, HH:mm')
                        : 'Never'}
                    </td>
                    <td className="px-5 py-4 text-right">
                      {(manageable || (isMe && !member.is_server_login)) && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="text"
                              className="px-1"
                              icon={<MoreVertical size={14} />}
                              aria-label={`Actions for ${member.primary_email}`}
                            />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-64">
                            {manageable && !isMe && member.has_login && (
                              <DropdownMenuItem onClick={() => passwordLink.mutate(member)}>
                                Make a link to set a new password
                              </DropdownMenuItem>
                            )}
                            {manageable && !isMe && member.mfa_enabled && (
                              <DropdownMenuItem onClick={() => resetTwoStep.mutate(member)}>
                                Turn off their two-step sign-in
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onClick={() => setToRemove(member)}>
                              {isMe ? 'Leave this organization' : 'Remove from this organization'}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {canManage && (invitations?.invitations ?? []).length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-foreground">Links that are waiting</h3>
          <div className="overflow-hidden rounded-[24px] border border-default bg-surface-100">
            {(invitations?.invitations ?? []).map((invitation) => (
              <div
                key={invitation.id}
                className="flex flex-col gap-3 border-b border-default px-5 py-4 last:border-b-0 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm text-foreground">{invitation.invited_email}</p>
                  <p className="text-xs text-foreground-lighter">
                    {invitation.resets_password
                      ? 'New password'
                      : `Invited as ${ROLE_NAMES[invitation.role_id as Role]}`}
                    {' · works until '}
                    {dayjs(invitation.expires_at).format('DD MMM YYYY, HH:mm')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {invitation.token && (
                    <Button
                      type="default"
                      className="rounded-full"
                      icon={<Copy size={14} />}
                      onClick={() => copy(linkOf(slug as string, invitation.token as string))}
                    >
                      Copy link
                    </Button>
                  )}
                  <Button
                    type="default"
                    className="rounded-full"
                    loading={revoke.isPending && revoke.variables === invitation.id}
                    onClick={() => revoke.mutate(invitation.id)}
                  >
                    Take back
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-3">
        <h3 className="text-foreground">What each role can do</h3>
        <div className="rounded-[24px] border border-default bg-surface-100 px-5 py-2">
          {ROLES.map((role) => (
            <div
              key={role}
              className="flex flex-col gap-1 border-b border-default py-3 last:border-b-0 sm:flex-row sm:gap-6"
            >
              <p className="w-32 shrink-0 text-sm text-foreground">{ROLE_NAMES[role]}</p>
              <p className="text-sm text-foreground-light">{ROLE_DESCRIPTIONS[role]}</p>
            </div>
          ))}
        </div>
        <p className="text-xs text-foreground-lighter">
          The server login is the username and password in this server&apos;s settings
          (DASHBOARD_USERNAME and DASHBOARD_PASSWORD). It owns every organization and cannot be
          removed, so there is always a way back in.
        </p>
      </div>

      <Dialog open={isInviting} onOpenChange={setIsInviting}>
        <DialogContent size="small">
          <DialogHeader>
            <DialogTitle>Invite a member</DialogTitle>
          </DialogHeader>
          <DialogSectionSeparator />
          <form onSubmit={onInvite}>
            <DialogSection className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label_Shadcn_ htmlFor="invite-email">Email address</Label_Shadcn_>
                <Input_Shadcn_
                  id="invite-email"
                  type="email"
                  autoComplete="off"
                  required
                  autoFocus
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label_Shadcn_ htmlFor="invite-role">Role</Label_Shadcn_>
                <Select_Shadcn_ value={inviteRole} onValueChange={setInviteRole}>
                  <SelectTrigger_Shadcn_ id="invite-role">
                    <SelectValue_Shadcn_ />
                  </SelectTrigger_Shadcn_>
                  <SelectContent_Shadcn_>
                    {givableRoles.map((role) => (
                      <SelectItem_Shadcn_ key={role} value={String(role)}>
                        {ROLE_NAMES[role]}
                      </SelectItem_Shadcn_>
                    ))}
                  </SelectContent_Shadcn_>
                </Select_Shadcn_>
                <p className="text-xs text-foreground-lighter">
                  {ROLE_DESCRIPTIONS[Number(inviteRole) as Role]}
                </p>
              </div>
              <p className="text-xs text-foreground-lighter">
                Socket sends no email. You get a link to pass on yourself. It works once, for 7
                days.
              </p>
            </DialogSection>
            <DialogFooter>
              <Button type="default" htmlType="button" onClick={() => setIsInviting(false)}>
                Cancel
              </Button>
              <Button htmlType="submit" loading={invite.isPending} disabled={!inviteEmail.trim()}>
                Make the link
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!link} onOpenChange={(open) => !open && setLink(undefined)}>
        <DialogContent size="small">
          <DialogHeader>
            <DialogTitle>
              {link?.kind === 'password' ? 'Link for a new password' : 'Invitation link'}
            </DialogTitle>
          </DialogHeader>
          <DialogSectionSeparator />
          <DialogSection className="flex flex-col gap-3">
            <p className="text-sm text-foreground-light">
              Send this link to {link?.email} yourself, for example in a chat. Whoever opens it
              first {link?.kind === 'password' ? 'sets the new password' : 'gets the login'}, so
              send it only to them.
            </p>
            <Input_Shadcn_
              readOnly
              value={link?.url ?? ''}
              aria-label="Link"
              onFocus={(event) => event.target.select()}
            />
          </DialogSection>
          <DialogFooter>
            <Button type="default" onClick={() => setLink(undefined)}>
              Done
            </Button>
            <Button icon={<Copy size={14} />} onClick={() => link && copy(link.url)}>
              Copy link
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmationModal
        visible={!!toRemove}
        variant="destructive"
        title={
          toRemove?.gotrue_id === me?.id
            ? 'Leave this organization?'
            : `Remove ${toRemove?.primary_email}?`
        }
        confirmLabel={toRemove?.gotrue_id === me?.id ? 'Leave' : 'Remove'}
        loading={remove.isPending}
        onCancel={() => setToRemove(undefined)}
        onConfirm={() => toRemove && remove.mutate(toRemove)}
      >
        <p className="text-sm text-foreground-light">
          {toRemove?.gotrue_id === me?.id
            ? 'You lose access to this organization and its projects at once.'
            : 'They lose access to this organization and its projects at once. If this is their only organization, their login is deleted.'}
        </p>
      </ConfirmationModal>
    </div>
  )
}

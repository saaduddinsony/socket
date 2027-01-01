import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Checkbox_Shadcn_, Modal } from 'ui'

import { BASE_PATH } from '@/lib/constants'

type DepartingItem = {
  kind: 'token' | 'app'
  id: number
  name: string
  detail: string
  lastUsedAt: string | null
  reachesBeyond: boolean
}
type DepartingAccess = {
  madeByThem: DepartingItem[]
  cantTell: DepartingItem[]
  recordChanged: DepartingItem[]
  sharedLoginTokens: boolean
}

interface DepartingAccessDialogProps {
  slug: string
  gotrueId: string
  memberLabel: string
  visible: boolean
  onClose: () => void
}

const keyOf = (item: DepartingItem) => `${item.kind}:${item.id}`

/**
 * What a member who has just been removed or lowered left behind: the tokens they made and the apps
 * they connected keep working, so a remaining owner looks the list over and revokes what should go.
 * Nothing is ticked to begin with — a running deployment may depend on one.
 */
export const DepartingAccessDialog = ({
  slug,
  gotrueId,
  memberLabel,
  visible,
  onClose,
}: DepartingAccessDialogProps) => {
  const queryClient = useQueryClient()
  const base = `${BASE_PATH}/api/platform/organizations/${slug}/departing-access/${gotrueId}`
  const [chosen, setChosen] = useState<Set<string>>(new Set())

  const {
    data: review,
    isPending,
    isError,
    error,
  } = useQuery({
    queryKey: ['departing-access', slug, gotrueId],
    enabled: visible,
    queryFn: async (): Promise<DepartingAccess> => {
      const response = await fetch(base, { headers: { Accept: 'application/json' } })
      const body = await response.json().catch(() => undefined)
      if (!response.ok) throw new Error(body?.error?.message ?? 'Could not read what they left behind')
      return body
    },
  })

  const { mutate: revoke, isPending: isRevoking } = useMutation({
    mutationFn: async (items: { kind: string; id: number }[]) => {
      const response = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revoke: items }),
      })
      const body = await response.json().catch(() => undefined)
      if (!response.ok) throw new Error(body?.error?.message ?? 'Could not revoke the access')
      return body as { revoked: number; failed: unknown[] }
    },
    onSuccess: async (result) => {
      toast.success(
        result.revoked === 1 ? 'Revoked 1 item' : `Revoked ${result.revoked} items`
      )
      setChosen(new Set())
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['departing-access', slug, gotrueId] }),
        queryClient.invalidateQueries({ queryKey: ['self-hosted', 'connected-apps'] }),
      ])
    },
    onError: (failure: Error) => toast.error(failure.message),
  })

  const toggle = (item: DepartingItem) => {
    const key = keyOf(item)
    setChosen((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const section = (title: string, explain: string, items: DepartingItem[]) => {
    if (items.length === 0) return null
    return (
      <div className="flex flex-col gap-y-2">
        <div>
          <p className="text-sm text-foreground">{title}</p>
          <p className="text-xs text-foreground-lighter">{explain}</p>
        </div>
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-default">
          {items.map((item) => (
            <li key={keyOf(item)} className="flex items-start gap-3 p-3">
              <Checkbox_Shadcn_
                checked={chosen.has(keyOf(item))}
                onCheckedChange={() => toggle(item)}
                disabled={item.reachesBeyond}
                className="mt-0.5"
              />
              <div className="min-w-0">
                <p className="truncate text-sm text-foreground" title={item.name}>
                  {item.kind === 'app' ? 'App' : 'Token'}: {item.name}
                </p>
                <p className="text-xs text-foreground-lighter">
                  {item.detail}
                  {'. '}
                  {item.lastUsedAt ? `Last used ${dayjs(item.lastUsedAt).fromNow()}.` : 'Not used yet.'}
                </p>
                {item.reachesBeyond && (
                  <p className="mt-0.5 text-xs text-warning">
                    Reaches other organisations too. Ask someone who runs the server to revoke it.
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  const nothing =
    !!review &&
    review.madeByThem.length === 0 &&
    review.cantTell.length === 0 &&
    review.recordChanged.length === 0 &&
    !review.sharedLoginTokens

  return (
    <Modal
      visible={visible}
      size="large"
      header={`What ${memberLabel} left behind`}
      onCancel={onClose}
    >
      <Modal.Content className="flex flex-col gap-y-4">
        <p className="text-sm text-foreground-light">
          Their access tokens and connected apps keep working until someone revokes them. Nothing is
          revoked on its own, because a deployment may depend on one. Tick what should go.
        </p>

        {isPending && <p className="text-sm text-foreground-lighter">Loading…</p>}
        {isError && (
          <p role="alert" className="text-sm text-destructive">
            {(error as Error).message}. The member was still removed; you can open this again to try.
          </p>
        )}
        {nothing && <p className="text-sm text-foreground-lighter">Nothing is left behind.</p>}

        {review && (
          <>
            {section(
              'They made these',
              'Signed as made by them.',
              review.madeByThem
            )}
            {section(
              'We can’t tell who made these',
              'No maker was recorded, so they may or may not be theirs.',
              review.cantTell
            )}
            {section(
              'The record of who made these was changed',
              'A maker was recorded but its signature no longer matches, so the row was altered.',
              review.recordChanged
            )}
            {review.sharedLoginTokens && (
              <p className="rounded-lg border border-dashed border-default p-3 text-xs text-foreground-light">
                Some tokens were made with the shared login, which can’t be tied to one person. They
                stand in the access-tokens list. If {memberLabel} may have known the shared password,
                change it.
              </p>
            )}
          </>
        )}
      </Modal.Content>

      <Modal.Separator />
      <Modal.Content className="flex items-center justify-end gap-2">
        <Button type="default" onClick={onClose} disabled={isRevoking}>
          Close
        </Button>
        <Button
          type="danger"
          loading={isRevoking}
          disabled={chosen.size === 0}
          onClick={() => {
            const items = [...chosen].map((key) => {
              const [kind, id] = key.split(':')
              return { kind, id: Number(id) }
            })
            revoke(items)
          }}
        >
          {chosen.size === 0 ? 'Revoke selected' : `Revoke selected (${chosen.size})`}
        </Button>
      </Modal.Content>
    </Modal>
  )
}

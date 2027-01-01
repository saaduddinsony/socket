import { Plus, Trash2 } from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox_Shadcn_,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { useReplayChange, useReplayPolicies } from './useReplay'
import AlertError from '@/components/ui/AlertError'
import {
  createAccessRuleSql,
  dropPolicySql,
  policyAbilities,
  STORING_OFF_POLICY,
  validateAccessRule,
  type AccessRule,
  type ReplayPolicy,
} from '@/lib/realtime/replay'

const ROLE_NAMES: Record<string, string> = {
  authenticated: 'Signed-in users',
  anon: 'Anyone with the anon key',
  public: 'Everyone',
  service_role: 'The service key',
}

const who = (policy: ReplayPolicy) =>
  policy.roles.map((role) => ROLE_NAMES[role] ?? role).join(', ') || 'Everyone'

const NEW_RULE: AccessRule = {
  match: 'prefix',
  topic: 'room:',
  role: 'authenticated',
  replay: true,
  send: true,
  store: true,
}

const Allow = ({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string
  label: string
  hint: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) => (
  <div className="flex items-start gap-3">
    <Checkbox_Shadcn_
      id={id}
      checked={checked}
      disabled={disabled}
      onCheckedChange={(value) => onChange(value === true)}
      className="mt-0.5"
    />
    <div className="space-y-0.5">
      <Label_Shadcn_ htmlFor={id} className="text-sm text-foreground">
        {label}
      </Label_Shadcn_>
      <p className="text-xs text-foreground-light">{hint}</p>
    </div>
  </div>
)

const NewRuleDialog = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
  const [rule, setRule] = useState<AccessRule>(NEW_RULE)
  const change = useReplayChange()
  const problem = validateAccessRule(rule)
  const set = (patch: Partial<AccessRule>) => setRule((current) => ({ ...current, ...patch }))

  const save = () => {
    if (problem) return
    change.mutate(
      { sql: createAccessRuleSql(rule), done: 'Access rule added' },
      {
        onSuccess: () => {
          setRule(NEW_RULE)
          onClose()
        },
      }
    )
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="medium">
        <DialogHeader>
          <DialogTitle>Add an access rule</DialogTitle>
          <DialogDescription>
            A rule is saved as row-level security policies on realtime.messages.
          </DialogDescription>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="space-y-5">
          <div className="space-y-2">
            <Label_Shadcn_ htmlFor="replay-rule-role">Who</Label_Shadcn_>
            <Select_Shadcn_
              value={rule.role}
              onValueChange={(value) => set({ role: value as AccessRule['role'] })}
            >
              <SelectTrigger_Shadcn_ id="replay-rule-role">
                <SelectValue_Shadcn_ />
              </SelectTrigger_Shadcn_>
              <SelectContent_Shadcn_>
                <SelectItem_Shadcn_ value="authenticated">Signed-in users</SelectItem_Shadcn_>
                <SelectItem_Shadcn_ value="anon">Anyone with the anon key</SelectItem_Shadcn_>
              </SelectContent_Shadcn_>
            </Select_Shadcn_>
          </div>
          <div className="space-y-2">
            <Label_Shadcn_ htmlFor="replay-rule-topic">Channels</Label_Shadcn_>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Select_Shadcn_
                value={rule.match}
                onValueChange={(value) => set({ match: value as AccessRule['match'] })}
              >
                <SelectTrigger_Shadcn_ className="sm:w-44" aria-label="Which channels">
                  <SelectValue_Shadcn_ />
                </SelectTrigger_Shadcn_>
                <SelectContent_Shadcn_>
                  <SelectItem_Shadcn_ value="prefix">Name starts with</SelectItem_Shadcn_>
                  <SelectItem_Shadcn_ value="exact">Name is exactly</SelectItem_Shadcn_>
                  <SelectItem_Shadcn_ value="any">Every channel</SelectItem_Shadcn_>
                </SelectContent_Shadcn_>
              </Select_Shadcn_>
              {rule.match !== 'any' && (
                <Input_Shadcn_
                  id="replay-rule-topic"
                  value={rule.topic}
                  placeholder="room:"
                  onChange={(event) => set({ topic: event.target.value })}
                  className="flex-1 font-mono"
                />
              )}
            </div>
          </div>
          <div className="space-y-3">
            <p className="text-sm text-foreground">Allow</p>
            <Allow
              id="replay-rule-replay"
              label="Join and replay"
              hint="Join the private channel, receive its messages and get the ones missed."
              checked={rule.replay}
              onChange={(replay) => set({ replay })}
            />
            <Allow
              id="replay-rule-send"
              label="Send"
              hint="Send messages to the channel."
              checked={rule.send}
              onChange={(send) => set({ send, store: send ? rule.store : false })}
            />
            <Allow
              id="replay-rule-store"
              label="Store"
              hint="Keep a sent message for replay by sending it with persist."
              checked={rule.store}
              disabled={!rule.send}
              onChange={(store) => set({ store })}
            />
          </div>
        </DialogSection>
        <DialogFooter>
          <Button type="default" onClick={onClose} disabled={change.isPending}>
            Cancel
          </Button>
          <Button type="primary" onClick={save} loading={change.isPending} disabled={!!problem}>
            Add rule
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export const ReplayAccess = ({ projectRef }: { projectRef: string }) => {
  const { data, isPending, isError, error } = useReplayPolicies(true)
  const change = useReplayChange()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<ReplayPolicy>()
  const policies = (data ?? []).filter((policy) => policy.name !== STORING_OFF_POLICY)

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div className="space-y-1.5">
          <CardTitle>Who can store and replay</CardTitle>
          <CardDescription>
            Replay works on private channels, and nobody can join one until a rule allows it. The
            service key is not bound by these rules.
          </CardDescription>
        </div>
        <Button type="primary" icon={<Plus size={14} />} onClick={() => setAdding(true)}>
          Add rule
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {isPending && (
          <div className="p-6">
            <GenericSkeletonLoader />
          </div>
        )}
        {isError && (
          <div className="p-6">
            <AlertError error={error} subject="The access rules could not be read" />
          </div>
        )}
        {!isPending && !isError && policies.length === 0 && (
          <div className="px-6 py-10 text-center">
            <p className="text-sm text-foreground">No rules yet</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-foreground-light">
              Without a rule only the service key can use private channels. Add one to let your
              users join, store and replay.
            </p>
          </div>
        )}
        {policies.length > 0 && (
          <ul className="divide-y divide-border">
            {policies.map((policy) => {
              const can = policyAbilities(policy)
              return (
                <li
                  key={policy.name}
                  className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="truncate text-sm text-foreground" title={policy.name}>
                      {policy.name}
                    </p>
                    <p className="text-xs text-foreground-light">{who(policy)}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {!policy.permissive && <Badge variant="warning">Restricts</Badge>}
                    {can.replay && <Badge>Join and replay</Badge>}
                    {can.send && <Badge>Send</Badge>}
                    {can.store && <Badge>Store</Badge>}
                    <Button
                      type="text"
                      className="px-1.5"
                      aria-label={`Remove ${policy.name}`}
                      icon={<Trash2 size={14} />}
                      onClick={() => setRemoving(policy)}
                    />
                  </div>
                </li>
              )
            })}
          </ul>
        )}
        <div className="border-t border-border px-6 py-3 text-xs text-foreground-light">
          These are the policies on realtime.messages. Write your own conditions in{' '}
          <Link
            href={`/project/${projectRef}/realtime/policies`}
            className="text-foreground underline"
          >
            Policies
          </Link>
          .
        </div>
      </CardContent>

      <NewRuleDialog open={adding} onClose={() => setAdding(false)} />
      <ConfirmationModal
        visible={!!removing}
        variant="destructive"
        title="Remove this rule?"
        description={`"${removing?.name ?? ''}" is deleted. Whoever it let in can no longer do what it allowed.`}
        confirmLabel="Remove rule"
        loading={change.isPending}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (!removing) return
          change.mutate(
            { sql: dropPolicySql(removing.name), done: 'Rule removed' },
            { onSettled: () => setRemoving(undefined) }
          )
        }}
      />
    </Card>
  )
}

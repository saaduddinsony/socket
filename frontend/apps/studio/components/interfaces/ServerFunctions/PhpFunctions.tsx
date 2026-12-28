import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Card, Switch } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import {
  useFunctionsStatusQuery,
  usePhpFunctionsMutation,
  useUpdateFunctionMutation,
  type FunctionDetail,
} from '@/data/functions/functions-query'
import { useSignedInPerson } from '@/data/self-hosted-team/team'
import { ROLE } from '@/lib/api/self-hosted/team/roles'

/** Whether the signed-in person owns this installation: only an owner writes PHP functions and lets them run. */
export const useIsOwner = () => {
  const { data: me } = useSignedInPerson()
  return !!me?.organizations.some((organization) => organization.role_id === ROLE.OWNER)
}

/**
 * On shared hosting Socket is a PHP application. Functions can be written in PHP there, which
 * needs nothing from the host, and in TypeScript where Deno is installed.
 */
export const PhpFunctionsSwitch = ({ projectRef }: { projectRef?: string }) => {
  const { data: status } = useFunctionsStatusQuery(projectRef)
  const { mutate: change, isPending } = usePhpFunctionsMutation(projectRef)
  const [asking, setAsking] = useState(false)
  const isOwner = useIsOwner()
  if (!status) return null

  const set = (php: boolean) =>
    change(php, {
      onSuccess: () => {
        setAsking(false)
        toast.success(php ? 'Functions in PHP can run now' : 'Functions in PHP no longer run')
      },
      onError: (error) => toast.error(error.message),
    })

  return (
    <>
      <Card className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-1">
          <label htmlFor="php-functions" className="text-sm text-foreground">
            Functions in PHP
          </label>
          <p className="text-sm text-foreground-light max-w-2xl">
            They run on every host, inside Socket itself. So such a function can read everything
            this installation holds: every project&apos;s data, keys and passwords, and the other
            files of your hosting account. It can also reach your host&apos;s inner network. Only
            owners can switch this on, and only owners write functions in PHP.
          </p>
          <p className="text-xs text-foreground-lighter mt-1">
            {status.typescript
              ? 'Functions in TypeScript run here too. They reach the internet and their own project only.'
              : 'Functions in TypeScript need Deno 2.9 or later, which is not on this server. They are kept, and can be exported.'}
          </p>
        </div>
        <Switch
          id="php-functions"
          checked={status.php === true}
          disabled={!isOwner || isPending}
          title={isOwner ? undefined : 'Only an owner can change this'}
          onCheckedChange={(checked) => (checked ? setAsking(true) : set(false))}
        />
      </Card>
      <ConfirmationModal
        visible={asking}
        variant="warning"
        title="Let functions in PHP run?"
        confirmLabel="Switch on"
        loading={isPending}
        onCancel={() => setAsking(false)}
        onConfirm={() => set(true)}
      >
        <p className="text-sm text-foreground-light">
          A function in PHP can read and change everything this installation holds: every
          project&apos;s data, keys and passwords, and the other files of your hosting account. It
          can also reach your host&apos;s inner network. Save only code that you have read.
        </p>
      </ConfirmationModal>
    </>
  )
}

/** Code that came another way than from an owner's hand waits here until an owner has read it. */
export const PhpFunctionNotice = ({
  projectRef,
  fn,
  dirty,
}: {
  projectRef?: string
  fn: FunctionDetail
  dirty: boolean
}) => {
  const isOwner = useIsOwner()
  const { mutate: allow, isPending } = useUpdateFunctionMutation(projectRef, fn.slug)
  if (!fn.entrypoint.endsWith('.php')) return null
  if (!fn.waits_for_owner)
    return isOwner ? null : (
      <Admonition
        type="default"
        title="Only an owner can change this function"
        description="It is written in PHP, so it can read everything this installation holds."
      />
    )

  return (
    <Admonition
      type="warning"
      title="This version waits for an owner"
      description="No owner wrote it here: it came with a branch, a restore or an import, or was changed outside this page. In PHP it can read everything this installation holds, so it runs once an owner has read it and allows it."
    >
      {isOwner && (
        <Button
          type="default"
          className="mt-2"
          loading={isPending}
          disabled={dirty}
          onClick={() =>
            allow(
              { allow: fn.waiting },
              {
                onSuccess: (updated) =>
                  updated.waits_for_owner
                    ? toast.error('It was changed in the meantime. Read it again.')
                    : toast.success(`Version ${updated.version} may run`),
                onError: (error) => toast.error(error.message),
              }
            )
          }
        >
          I have read it, let it run
        </Button>
      )}
    </Admonition>
  )
}

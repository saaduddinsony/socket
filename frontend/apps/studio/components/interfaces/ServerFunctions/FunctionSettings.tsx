import { useRouter } from 'next/router'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Card, CardContent, CardFooter, Input_Shadcn_, Label_Shadcn_, Switch } from 'ui'
import { CodeBlock } from 'ui-patterns/CodeBlock'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { clientExample, curlExample } from './ServerFunctions.utils'
import CopyButton from '@/components/ui/CopyButton'
import {
  useDeleteFunctionMutation,
  useFunctionsStatusQuery,
  useUpdateFunctionMutation,
  type FunctionDetail,
} from '@/data/functions/functions-query'

export const FunctionSettings = ({
  projectRef,
  fn,
}: {
  projectRef?: string
  fn: FunctionDetail
}) => {
  const router = useRouter()
  const { data: status } = useFunctionsStatusQuery(projectRef)
  const { mutate: update, isPending: isSaving } = useUpdateFunctionMutation(projectRef, fn.slug)
  const { mutate: remove, isPending: isDeleting } = useDeleteFunctionMutation(projectRef)
  const [name, setName] = useState(fn.name)
  const [verifyJwt, setVerifyJwt] = useState(fn.verify_jwt)
  const [confirming, setConfirming] = useState(false)

  const base = status?.url ?? '/functions/v1'
  const changed = name.trim() !== fn.name || verifyJwt !== fn.verify_jwt

  const onSave = () =>
    update(
      { name: name.trim(), verify_jwt: verifyJwt },
      {
        onSuccess: () => toast.success('Settings saved'),
        onError: (error) => toast.error(error.message),
      }
    )

  const onDelete = () =>
    remove(fn.slug, {
      onSuccess: () => {
        toast.success(`Deleted ${fn.slug}`)
        router.push(`/project/${projectRef}/functions`)
      },
      onError: (error) => {
        setConfirming(false)
        toast.error(error.message)
      },
    })

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-2">
          <Label_Shadcn_>Address</Label_Shadcn_>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-full border border-default bg-surface-200 px-4 py-2 text-xs text-foreground">
              {base}/{fn.slug}
            </code>
            <CopyButton type="default" text={`${base}/${fn.slug}`} />
          </div>
        </CardContent>
        <CardContent className="flex flex-col gap-2">
          <Label_Shadcn_ htmlFor="function-display-name">Display name</Label_Shadcn_>
          <Input_Shadcn_
            id="function-display-name"
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
          />
          <p className="text-xs text-foreground-lighter">
            Shown in the dashboard. The address keeps the name “{fn.slug}”.
          </p>
        </CardContent>
        <CardContent className="flex items-start justify-between gap-6">
          <div>
            <Label_Shadcn_ htmlFor="function-verify-jwt">Require a token</Label_Shadcn_>
            <p className="text-sm text-foreground-light mt-1 max-w-xl">
              On: a call needs one of the project’s keys or a signed-in user’s token, checked before
              your code runs. Off: anyone who knows the address can call it, which is what a webhook
              from another service needs. Check the caller in your code then.
            </p>
          </div>
          <Switch id="function-verify-jwt" checked={verifyJwt} onCheckedChange={setVerifyJwt} />
        </CardContent>
        <CardFooter className="justify-end gap-2">
          <Button
            type="default"
            disabled={!changed || isSaving}
            onClick={() => {
              setName(fn.name)
              setVerifyJwt(fn.verify_jwt)
            }}
          >
            Cancel
          </Button>
          <Button
            type="primary"
            onClick={onSave}
            loading={isSaving}
            disabled={!changed || !name.trim()}
          >
            Save
          </Button>
        </CardFooter>
      </Card>

      <div className="flex flex-col gap-3">
        <p className="text-sm text-foreground">Call it</p>
        <CodeBlock
          language="bash"
          className="rounded-2xl"
          value={curlExample(base, fn.slug, fn.verify_jwt)}
        />
        <CodeBlock language="js" className="rounded-2xl" value={clientExample(fn.slug)} />
      </div>

      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm text-foreground">Delete this function</p>
            <p className="text-sm text-foreground-light">
              Its address stops answering, and its files and schedules are removed.
            </p>
          </div>
          <Button type="danger" onClick={() => setConfirming(true)}>
            Delete function
          </Button>
        </CardContent>
      </Card>

      <ConfirmationModal
        visible={confirming}
        variant="destructive"
        title={`Delete ${fn.slug}?`}
        confirmLabel="Delete function"
        loading={isDeleting}
        onCancel={() => setConfirming(false)}
        onConfirm={onDelete}
      >
        <p className="text-sm text-foreground-light">
          This cannot be undone from the dashboard. A backup of the database made before now still
          holds the function.
        </p>
      </ConfirmationModal>
    </div>
  )
}

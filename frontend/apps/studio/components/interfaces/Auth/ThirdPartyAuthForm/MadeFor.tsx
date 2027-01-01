import { useParams } from 'common'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button, Input_Shadcn_ } from 'ui'

import type { ThirdPartyAuthIntegration } from '@/data/third-party-auth/integrations-query'
import { useThirdPartyAuthMadeForMutation } from '@/data/third-party-auth/integration-made-for-mutation'

/** "app, https://app.example.com" as a list, each once */
export const appsOf = (text: string) => [
  ...new Set(
    text
      .split(/[\s,]+/)
      .map((one) => one.trim())
      .filter((one) => one !== '')
  ),
]

interface MadeForProps {
  integration: ThirdPartyAuthIntegration
  disabled: boolean
}

export const MadeFor = ({ integration, disabled }: MadeForProps) => {
  const { ref: projectRef } = useParams()
  const saved = ((integration as { made_for?: string[] }).made_for ?? []).join(', ')
  const [text, setText] = useState(saved)
  const { mutate: save, isPending } = useThirdPartyAuthMadeForMutation({
    onSuccess: () => {
      toast.success('Saved which apps are accepted')
    },
  })

  useEffect(() => {
    setText(saved)
  }, [saved])

  const id = `made-for-${integration.id}`
  const isChanged = appsOf(text).join(', ') !== saved

  return (
    <form
      className="text-sm flex flex-col gap-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (!projectRef || !isChanged) return
        save({ projectRef, tpaId: integration.id, madeFor: appsOf(text) })
      }}
    >
      <div className="flex flex-row items-center gap-x-4">
        <label htmlFor={id} className="text-foreground-light w-36 shrink-0">
          Made for
        </label>
        <Input_Shadcn_
          id={id}
          aria-describedby={`${id}-help`}
          value={text}
          disabled={disabled || isPending}
          placeholder="Any app of this provider"
          onChange={(event) => setText(event.target.value)}
        />
        <Button
          type="default"
          htmlType="submit"
          disabled={disabled || !isChanged}
          loading={isPending}
        >
          Save
        </Button>
      </div>
      <p id={`${id}-help`} className="text-foreground-lighter">
        {saved === ''
          ? 'Every app that signs people in with this provider account is accepted. To accept only yours, enter what its tokens carry as '
          : 'Only tokens made for these apps are accepted. Separate several with a comma. The value is what the tokens carry as '}
        <code>aud</code>, or as <code>azp</code> or <code>client_id</code> where there is no{' '}
        <code>aud</code>.
      </p>
    </form>
  )
}

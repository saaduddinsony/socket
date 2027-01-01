import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { keys } from './keys'
import { handleError, patch } from '@/data/fetchers'
import type { ResponseError, UseCustomMutationOptions } from '@/types'

export type ThirdPartyAuthMadeForVariables = {
  projectRef: string
  tpaId: string
  madeFor: string[]
}

/** Which apps of the provider the tokens have to be made for. Only the edition for shared hosting has it. */
export async function updateThirdPartyMadeFor({
  projectRef,
  tpaId,
  madeFor,
}: ThirdPartyAuthMadeForVariables) {
  // The address isn't in the API's types, because Supabase has no such setting
  const { data, error } = await patch(
    '/v1/projects/{ref}/config/auth/third-party-auth/{tpa_id}' as any,
    {
      params: { path: { ref: projectRef, tpa_id: tpaId } },
      body: { made_for: madeFor },
    } as any
  )
  if (error) handleError(error)
  return data
}

type ThirdPartyAuthMadeForData = Awaited<ReturnType<typeof updateThirdPartyMadeFor>>

export const useThirdPartyAuthMadeForMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseCustomMutationOptions<
    ThirdPartyAuthMadeForData,
    ResponseError,
    ThirdPartyAuthMadeForVariables
  >,
  'mutationFn'
> = {}) => {
  const queryClient = useQueryClient()
  return useMutation<ThirdPartyAuthMadeForData, ResponseError, ThirdPartyAuthMadeForVariables>({
    mutationFn: (vars) => updateThirdPartyMadeFor(vars),
    async onSuccess(data, variables, context) {
      await queryClient.invalidateQueries({ queryKey: keys.integrations(variables.projectRef) })
      await onSuccess?.(data, variables, context)
    },
    async onError(data, variables, context) {
      if (onError === undefined) {
        toast.error(`Failed to save: ${data.message}`)
      } else {
        onError(data, variables, context)
      }
    },
    ...options,
  })
}

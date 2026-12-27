import { useMutation, useQueryClient } from '@tanstack/react-query'
import { components } from 'api-types'
import { toast } from 'sonner'

import { accessTokenKeys } from './keys'
import { handleError, post } from '@/data/fetchers'
import type { ResponseError, UseCustomMutationOptions } from '@/types'

export type AccessTokenAccess = 'read' | 'write' | 'full' | 'manage'

export type AccessTokenCreateVariables = components['schemas']['CreateAccessTokenBody'] & {
  /** Self-hosted: what the token may do. Left out: read only. */
  access?: AccessTokenAccess
  /** Self-hosted: the projects the token may reach. Left out: all of them. */
  project_refs?: string[]
}

export async function createAccessToken({
  name,
  scope,
  expires_at,
  access,
  project_refs,
}: AccessTokenCreateVariables) {
  const { data, error } = await post('/platform/profile/access-tokens', {
    body: { name, scope, expires_at, access, project_refs } as AccessTokenCreateVariables,
  })

  if (error) handleError(error)

  return data
}

type AccessTokenCreateData = Awaited<ReturnType<typeof createAccessToken>>

export type NewAccessToken = AccessTokenCreateData

export const useAccessTokenCreateMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseCustomMutationOptions<AccessTokenCreateData, ResponseError, AccessTokenCreateVariables>,
  'mutationFn'
> = {}) => {
  const queryClient = useQueryClient()

  return useMutation<AccessTokenCreateData, ResponseError, AccessTokenCreateVariables>({
    mutationFn: (vars) => createAccessToken(vars),
    async onSuccess(data, variables, context) {
      await queryClient.invalidateQueries({ queryKey: accessTokenKeys.list() })

      await onSuccess?.(data, variables, context)
    },
    async onError(data, variables, context) {
      if (onError === undefined) {
        toast.error(`Failed to create access token: ${data.message}`)
      } else {
        onError(data, variables, context)
      }
    },
    ...options,
  })
}

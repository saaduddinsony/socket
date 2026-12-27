import { useMutation, UseMutationOptions, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { requestJson } from '../read-json'
import { stripeSyncKeys } from './keys'
import { getStripeConnectionUrl } from './stripe-connection'
import { databaseKeys } from '@/data/database/keys'
import type { StripeConnection } from '@/lib/api/self-hosted/integrations/stripe'
import { useTrack } from '@/lib/telemetry/track'
import type { ResponseError } from '@/types'

export type StripeSyncInstallVariables = {
  projectRef: string
  stripeSecretKey: string
}

export async function installStripeSync({
  projectRef,
  stripeSecretKey,
}: StripeSyncInstallVariables): Promise<StripeConnection> {
  return requestJson(getStripeConnectionUrl(projectRef), {
    method: 'POST',
    body: JSON.stringify({ stripeSecretKey }),
  })
}

type StripeSyncInstallData = Awaited<ReturnType<typeof installStripeSync>>

export const useStripeSyncInstallMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseMutationOptions<StripeSyncInstallData, ResponseError, StripeSyncInstallVariables>,
  'mutationFn'
> = {}) => {
  const queryClient = useQueryClient()
  const track = useTrack()

  return useMutation<StripeSyncInstallData, ResponseError, StripeSyncInstallVariables>({
    mutationFn: (vars) => installStripeSync(vars),
    async onSuccess(data, variables, context) {
      const { projectRef } = variables

      track('integration_install_submitted', {
        integrationName: 'stripe_sync_engine',
      })

      // Invalidate schemas query to refresh installation status
      await queryClient.invalidateQueries({
        queryKey: databaseKeys.schemas(projectRef),
      })

      // Also invalidate any stripe sync related queries
      await queryClient.invalidateQueries({
        queryKey: stripeSyncKeys.all,
      })

      await onSuccess?.(data, variables, context)
    },
    async onError(data, variables, context) {
      if (onError === undefined) {
        toast.error(data.message)
      } else {
        onError(data, variables, context)
      }
    },
    ...options,
  })
}

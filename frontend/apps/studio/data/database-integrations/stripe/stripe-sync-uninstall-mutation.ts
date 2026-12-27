import { useMutation, UseMutationOptions, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { requestJson } from '../read-json'
import { stripeSyncKeys } from './keys'
import { getStripeConnectionUrl } from './stripe-connection'
import { databaseKeys } from '@/data/database/keys'
import type { StripeConnection } from '@/lib/api/self-hosted/integrations/stripe'
import { useTrack } from '@/lib/telemetry/track'
import type { ResponseError } from '@/types'

export type StripeSyncUninstallVariables = {
  projectRef: string
}

export async function uninstallStripeSync({
  projectRef,
}: StripeSyncUninstallVariables): Promise<StripeConnection> {
  return requestJson(getStripeConnectionUrl(projectRef), { method: 'DELETE' })
}

type StripeSyncUninstallData = Awaited<ReturnType<typeof uninstallStripeSync>>

export const useStripeSyncUninstallMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseMutationOptions<StripeSyncUninstallData, ResponseError, StripeSyncUninstallVariables>,
  'mutationFn'
> = {}) => {
  const queryClient = useQueryClient()
  const track = useTrack()

  return useMutation<StripeSyncUninstallData, ResponseError, StripeSyncUninstallVariables>({
    mutationFn: (vars) => uninstallStripeSync(vars),
    async onSuccess(data, variables, context) {
      const { projectRef } = variables

      track('integration_uninstall_submitted', {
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

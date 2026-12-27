import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { requestJson } from '../read-json'
import { stripeSyncKeys } from './keys'
import type { StripeConnection } from '@/lib/api/self-hosted/integrations/stripe'
import { BASE_PATH } from '@/lib/constants'

export const getStripeConnectionUrl = (projectRef: string) =>
  `${BASE_PATH}/api/platform/projects/${projectRef}/integrations/stripe`

/** What this server knows about the connection. The tables themselves are in the database. */
export const useStripeConnectionQuery = (projectRef?: string, enabled = true) =>
  useQuery<StripeConnection, Error>({
    queryKey: stripeSyncKeys.connection(projectRef),
    queryFn: ({ signal }) => requestJson(getStripeConnectionUrl(projectRef!), { signal }),
    enabled: !!projectRef && enabled,
    retry: false,
    refetchInterval: 15_000,
  })

export const useStripeSyncNowMutation = (projectRef?: string) => {
  const queryClient = useQueryClient()
  return useMutation<StripeConnection, Error>({
    mutationFn: () =>
      requestJson(getStripeConnectionUrl(projectRef!), {
        method: 'POST',
        body: JSON.stringify({ action: 'sync' }),
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: stripeSyncKeys.all }),
  })
}

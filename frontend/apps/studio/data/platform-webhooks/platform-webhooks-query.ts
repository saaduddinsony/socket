import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'

import type {
  UpsertWebhookEndpointInput,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookScope,
} from '@/components/interfaces/Platform/Webhooks/PlatformWebhooks.types'
import { BASE_PATH } from '@/lib/constants'

// The same empty lists each time, so that what depends on them does not start over
const NO_ENDPOINTS: WebhookEndpoint[] = []
const NO_DELIVERIES: WebhookDelivery[] = []
const NO_EVENTS: string[] = []

type Owner = { scope: WebhookScope; id?: string }

export const platformWebhooksKeys = {
  endpoints: ({ scope, id }: Owner) => ['platform-webhooks', scope, id] as const,
  deliveries: ({ scope, id }: Owner, endpointId?: string) =>
    ['platform-webhooks', scope, id, 'deliveries', endpointId] as const,
}

const addressOf = ({ scope, id }: Owner) =>
  `${BASE_PATH}/api/platform/${scope === 'organization' ? 'organizations' : 'projects'}/${encodeURIComponent(id ?? '')}/webhooks`

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(body !== undefined && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  const answer = await response.json().catch(() => null)
  if (!response.ok || !answer) {
    throw new Error(answer?.message ?? `The server answered ${response.status}`)
  }
  return answer as T
}

/** The webhook endpoints of the organization or project in the address, and what they got. */
export function usePlatformWebhooks(scope: WebhookScope, endpointId?: string) {
  const { slug, ref } = useParams()
  const owner: Owner = { scope, id: scope === 'organization' ? slug : ref }
  const address = addressOf(owner)
  const endpointAddress = (id: string) => `${address}/${encodeURIComponent(id)}`
  const queryClient = useQueryClient()

  const endpoints = useQuery({
    queryKey: platformWebhooksKeys.endpoints(owner),
    queryFn: () => request<{ endpoints: WebhookEndpoint[]; eventTypes: string[] }>(address),
    enabled: !!owner.id,
  })
  const deliveries = useQuery({
    queryKey: platformWebhooksKeys.deliveries(owner, endpointId),
    queryFn: () =>
      request<{ deliveries: WebhookDelivery[] }>(`${endpointAddress(endpointId!)}/deliveries`),
    enabled:
      !!owner.id && !!endpointId && !!endpoints.data?.endpoints.some((e) => e.id === endpointId),
    // Messages come and go while the page is open, and quickly while one is being sent
    refetchInterval: (query) =>
      query.state.data?.deliveries.some(
        (delivery) =>
          delivery.status === 'pending' &&
          (!delivery.nextAttemptAt || new Date(delivery.nextAttemptAt).getTime() < Date.now() + 5000)
      )
        ? 1500
        : 15_000,
  })

  // An answer can turn an endpoint off (410 Gone), so both lists are read again
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: platformWebhooksKeys.endpoints(owner) })

  const create = useMutation({
    mutationFn: (input: UpsertWebhookEndpointInput) =>
      request<{ endpoint: WebhookEndpoint; signingSecret: string }>(address, 'POST', input),
    onSuccess: refresh,
  })
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpsertWebhookEndpointInput }) =>
      request<WebhookEndpoint>(endpointAddress(id), 'PUT', input),
    onSuccess: refresh,
  })
  const remove = useMutation({
    mutationFn: (id: string) => request<{ id: string }>(endpointAddress(id), 'DELETE'),
    onSuccess: refresh,
  })
  const regenerate = useMutation({
    mutationFn: (id: string) =>
      request<{ signingSecret: string }>(`${endpointAddress(id)}/secret`, 'POST'),
  })
  const retry = useMutation({
    mutationFn: (deliveryId: string) =>
      request<{ id: string }>(
        `${endpointAddress(endpointId!)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
        'POST'
      ),
    onSettled: refresh,
  })
  const test = useMutation({
    mutationFn: (id: string) => request<{ id: string }>(`${endpointAddress(id)}/test`, 'POST'),
    onSettled: refresh,
  })

  return {
    endpoints: endpoints.data?.endpoints ?? NO_ENDPOINTS,
    eventTypes: endpoints.data?.eventTypes ?? NO_EVENTS,
    isLoading: endpoints.isPending,
    error: endpoints.error,
    deliveries: deliveries.data?.deliveries ?? NO_DELIVERIES,
    isLoadingDeliveries: deliveries.isPending,
    deliveriesError: deliveries.error,
    create,
    update,
    remove,
    regenerate,
    retry,
    test,
  }
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'

import type {
  UpsertWebhookEndpointInput,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookScope,
} from './PlatformWebhooks.types'
import { BASE_PATH } from '@/lib/constants'

type Listing = {
  endpoints: WebhookEndpoint[]
  deliveries: WebhookDelivery[]
  eventTypes: { type: string; description: string }[]
}

async function request<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const answer = await response.json().catch(() => null)
  if (!response.ok || !answer) {
    throw new Error(answer?.message ?? `The server answered ${response.status}`)
  }
  return answer as T
}

/**
 * The endpoints and deliveries of the organization or project in the address, kept on the
 * server. Every change is sent there first and shown once the server has it.
 */
export const usePlatformWebhooksStore = (scope: WebhookScope) => {
  const { slug, ref } = useParams()
  const owner = scope === 'organization' ? slug : ref
  const base =
    scope === 'organization'
      ? `${BASE_PATH}/api/platform/organizations/${slug}/webhooks`
      : `${BASE_PATH}/api/platform/projects/${ref}/webhooks`
  const queryKey = ['self-hosted', 'platform-webhooks', scope, owner] as const
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey })

  const { data, error, isPending } = useQuery({
    queryKey,
    queryFn: () => request<Listing>(base),
    enabled: !!owner,
    // A delivery that is waiting changes without anyone clicking
    refetchInterval: (query) =>
      query.state.data?.deliveries.some((delivery) => delivery.status === 'pending')
        ? 10_000
        : false,
  })

  const create = useMutation({
    mutationFn: (input: UpsertWebhookEndpointInput) =>
      request<{ endpoint: WebhookEndpoint; signingSecret: string }>(base, 'POST', input),
    onSuccess: ({ endpoint }) => {
      // Shown at once: the page opens the new endpoint right after this
      queryClient.setQueryData<Listing>(queryKey, (current) =>
        current ? { ...current, endpoints: [endpoint, ...current.endpoints] } : current
      )
      return refresh()
    },
  })
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: UpsertWebhookEndpointInput }) =>
      request<WebhookEndpoint>(`${base}/${id}`, 'PATCH', input),
    onSuccess: refresh,
  })
  const remove = useMutation({
    mutationFn: (id: string) => request<{ removed: boolean }>(`${base}/${id}`, 'DELETE'),
    onSuccess: refresh,
  })
  const secret = useMutation({
    mutationFn: (id: string) =>
      request<{ signingSecret: string }>(`${base}/${id}/secret`, 'POST', {}),
  })
  const retry = useMutation({
    mutationFn: (id: string) =>
      request<WebhookDelivery>(`${base}/deliveries/${id}/retry`, 'POST', {}),
    onSettled: refresh,
  })
  const test = useMutation({
    mutationFn: (id: string) => request<WebhookDelivery>(`${base}/${id}/test`, 'POST', {}),
    onSettled: refresh,
  })

  return {
    endpoints: data?.endpoints ?? [],
    deliveries: data?.deliveries ?? [],
    eventTypes: data?.eventTypes ?? [],
    isLoading: isPending,
    error: error as Error | null,
    createEndpoint: async (input: UpsertWebhookEndpointInput) => {
      const { endpoint, signingSecret } = await create.mutateAsync(input)
      return { endpointId: endpoint.id, signingSecret }
    },
    updateEndpoint: (endpointId: string, input: UpsertWebhookEndpointInput) =>
      update.mutateAsync({ id: endpointId, input }),
    deleteEndpoint: (endpointId: string) => remove.mutateAsync(endpointId),
    regenerateSecret: async (endpointId: string) =>
      (await secret.mutateAsync(endpointId)).signingSecret,
    retryDelivery: (deliveryId: string) => retry.mutateAsync(deliveryId),
    sendTestEvent: (endpointId: string) => test.mutateAsync(endpointId),
    isSendingTest: test.isPending,
  }
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { BASE_PATH } from '@/lib/constants'
import type {
  Pipeline,
  PipelineKind,
  PipelineSettings,
  SourceTableInfo,
} from '@/lib/pipelines/pipelines'
import { ResponseError } from '@/types'

export const pipelineKeys = {
  list: (projectRef: string | undefined) => ['projects', projectRef, 'pipelines'] as const,
  tables: (projectRef: string | undefined) =>
    ['projects', projectRef, 'pipelines', 'tables'] as const,
}

const address = (projectRef: string, path = '') =>
  `${BASE_PATH}/api/platform/projects/${encodeURIComponent(projectRef)}/pipelines${path}`

async function request<T>(
  url: string,
  init: { method: string; body?: unknown; signal?: AbortSignal }
) {
  const response = await fetch(url, {
    method: init.method,
    signal: init.signal,
    headers: init.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || body === null) {
    throw new ResponseError(
      body?.message || body?.error?.message || `The server answered ${response.status}`,
      response.status
    )
  }
  return body as T
}

export const usePipelinesQuery = (projectRef: string | undefined) =>
  useQuery<Pipeline[], ResponseError>({
    queryKey: pipelineKeys.list(projectRef),
    queryFn: ({ signal }) => request(address(projectRef!), { method: 'GET', signal }),
    enabled: !!projectRef,
    // The numbers move while people look at them
    refetchInterval: ({ state }) => (state.data?.length ? 3000 : false),
  })

export const useSourceTablesQuery = (projectRef: string | undefined, enabled: boolean) =>
  useQuery<SourceTableInfo[], ResponseError>({
    queryKey: pipelineKeys.tables(projectRef),
    queryFn: ({ signal }) => request(address(projectRef!, '/tables'), { method: 'GET', signal }),
    enabled: enabled && !!projectRef,
    staleTime: 0,
  })

export type PipelineConfigInput = Record<string, string | number | undefined>

export const testPipelineDestination = (
  projectRef: string,
  body: { id?: string; kind: PipelineKind; config: PipelineConfigInput }
) => request<{ ok: true }>(address(projectRef, '/test'), { method: 'POST', body })

export type PipelineChange =
  | { do: 'create'; body: PipelineSettings & { kind: PipelineKind; config: PipelineConfigInput } }
  | {
      do: 'update'
      id: string
      body: Partial<PipelineSettings> & { enabled?: boolean; config?: PipelineConfigInput }
    }
  | { do: 'start-over'; id: string }
  | { do: 'delete'; id: string }

export function usePipelineMutation(projectRef: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation<unknown, ResponseError, PipelineChange>({
    mutationFn: (change) => {
      switch (change.do) {
        case 'create':
          return request(address(projectRef!), { method: 'POST', body: change.body })
        case 'update':
          return request(address(projectRef!, `/${change.id}`), {
            method: 'PATCH',
            body: change.body,
          })
        case 'start-over':
          return request(address(projectRef!, `/${change.id}/start-over`), { method: 'POST' })
        case 'delete':
          return request(address(projectRef!, `/${change.id}`), { method: 'DELETE' })
      }
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: pipelineKeys.list(projectRef), exact: true }),
  })
}

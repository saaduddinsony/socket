import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type { CellResult } from '@/lib/api/self-hosted/notebooks'
import { BASE_PATH } from '@/lib/constants'
import type { Notebook, NotebookCell, NotebookSummary } from '@/lib/notebooks/notebook'
import { ResponseError } from '@/types'

export type { CellResult }

export const notebookKeys = {
  list: (projectRef: string | undefined) => ['projects', projectRef, 'notebooks'] as const,
  one: (projectRef: string | undefined, id: string | undefined) =>
    ['projects', projectRef, 'notebooks', id] as const,
  ask: (projectRef: string | undefined) => ['projects', projectRef, 'notebooks-ask'] as const,
}

const address = (projectRef: string, path = '') =>
  `${BASE_PATH}/api/platform/projects/${encodeURIComponent(projectRef)}/notebooks${path}`

async function request<T>(
  url: string,
  init?: { method: string; body?: unknown; signal?: AbortSignal }
) {
  const response = await fetch(url, {
    method: init?.method,
    signal: init?.signal,
    headers: init?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || body === null) {
    throw new ResponseError(
      body?.formattedError ||
        body?.message ||
        body?.error?.message ||
        `The server answered ${response.status}`,
      response.status
    )
  }
  return body as T
}

export const useNotebooksQuery = (projectRef: string | undefined) =>
  useQuery<NotebookSummary[], ResponseError>({
    queryKey: notebookKeys.list(projectRef),
    queryFn: ({ signal }) => request(address(projectRef!), { method: 'GET', signal }),
    enabled: !!projectRef,
  })

/** One notebook. The editor holds the copy being changed, so it is not read again by itself. */
export const useNotebookQuery = (projectRef: string | undefined, id: string | undefined) =>
  useQuery<Notebook, ResponseError>({
    queryKey: notebookKeys.one(projectRef, id),
    queryFn: ({ signal }) => request(address(projectRef!, `/${id}`), { method: 'GET', signal }),
    enabled: !!projectRef && !!id,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: (count, error) => error.code !== 404 && count < 2,
  })

export type NotebookDraft = { name: string; description?: string; cells?: NotebookCell[] }

export function useCreateNotebookMutation(projectRef: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation<Notebook, ResponseError, NotebookDraft>({
    mutationFn: (draft) => request(address(projectRef!), { method: 'POST', body: draft }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: notebookKeys.list(projectRef), exact: true }),
  })
}

export function useDeleteNotebookMutation(projectRef: string | undefined) {
  const queryClient = useQueryClient()
  return useMutation<unknown, ResponseError, string>({
    mutationFn: (id) => request(address(projectRef!, `/${id}`), { method: 'DELETE' }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: notebookKeys.list(projectRef), exact: true }),
  })
}

export const getNotebook = (projectRef: string, id: string) =>
  request<Notebook>(address(projectRef, `/${id}`), { method: 'GET' })

export const saveNotebook = (
  projectRef: string,
  id: string,
  notebook: NotebookDraft & { version: number }
) => request<Notebook>(address(projectRef, `/${id}`), { method: 'PATCH', body: notebook })

export const runNotebookCell = (
  projectRef: string,
  variables: { sql: string; allowChanges: boolean },
  signal?: AbortSignal
) =>
  request<CellResult>(address(projectRef, '/run'), {
    method: 'POST',
    body: { sql: variables.sql, allow_changes: variables.allowChanges },
    signal,
  })

export const useNotebookAskAvailableQuery = (projectRef: string | undefined, enabled: boolean) =>
  useQuery<{ available: boolean }, ResponseError>({
    queryKey: notebookKeys.ask(projectRef),
    queryFn: ({ signal }) => request(address(projectRef!, '/ask'), { method: 'GET', signal }),
    enabled: enabled && !!projectRef,
  })

export const useNotebookAskMutation = (projectRef: string | undefined) =>
  useMutation<
    { cells: NotebookCell[] },
    ResponseError,
    { question: string; cells: NotebookCell[]; cellId?: string }
  >({
    mutationFn: ({ question, cells, cellId }) =>
      request(address(projectRef!, '/ask'), {
        method: 'POST',
        body: { question, cells, cell_id: cellId },
      }),
  })

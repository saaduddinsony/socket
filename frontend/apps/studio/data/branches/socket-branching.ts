// Merging a branch on a self-hosted server: the preview, the merge itself and the history.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { branchKeys } from './keys'
import type { Branch } from './branches-query'
import type {
  MergeDirection,
  MergePreview,
  MergeRecord,
  MergeResult,
} from '@/lib/api/self-hosted/branching/branches'
import type { Resolution } from '@/lib/api/self-hosted/branching/plan'
import { BASE_PATH } from '@/lib/constants'

export type { MergeDirection, MergePreview, MergeRecord, MergeResult, Resolution }

/** What a self-hosted server adds to a branch */
export type SocketBranch = Branch & {
  /** 'stack': its own database, sign-ins and files. 'schema': the older kind. */
  kind?: 'main' | 'stack' | 'schema'
  status_detail?: string | null
  merged_at?: string | null
  api_url?: string | null
}

export const isBranchBeingMade = (branch: Pick<Branch, 'status'>) =>
  branch.status === 'CREATING_PROJECT' || branch.status === 'RUNNING_MIGRATIONS'

export class MergeRequestError extends Error {
  constructor(
    message: string,
    public details?: { reason?: string; backup?: string }
  ) {
    super(message)
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new MergeRequestError(
      body?.message ?? `The server answered ${response.status}`,
      body?.details
    )
  }
  return body as T
}

const mergeUrl = (projectRef: string, branchId: string) =>
  `${BASE_PATH}/api/platform/projects/${projectRef}/branches/${encodeURIComponent(branchId)}/merge`

export const socketBranchKeys = {
  preview: (
    projectRef: string | undefined,
    branchId: string | undefined,
    direction: MergeDirection,
    resolutions: Record<string, Resolution>
  ) => ['projects', projectRef, 'branch-merge', branchId, direction, resolutions] as const,
  merges: (projectRef: string | undefined) => ['projects', projectRef, 'branch-merges'] as const,
}

type PreviewVariables = {
  projectRef?: string
  branchId?: string
  direction: MergeDirection
  resolutions: Record<string, Resolution>
}

export function useMergePreviewQuery(
  { projectRef, branchId, direction, resolutions }: PreviewVariables,
  { enabled = true }: { enabled?: boolean } = {}
) {
  return useQuery<MergePreview, MergeRequestError>({
    queryKey: socketBranchKeys.preview(projectRef, branchId, direction, resolutions),
    queryFn: () => {
      const query = new URLSearchParams({ direction })
      if (Object.keys(resolutions).length) query.set('resolutions', JSON.stringify(resolutions))
      return request<MergePreview>(`${mergeUrl(projectRef!, branchId!)}?${query}`)
    },
    enabled: enabled && !!projectRef && !!branchId,
    // Both databases can change at any time, so never show a remembered plan as current
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
}

type MergeVariables = PreviewVariables & { hash: string; confirmed: string[] }

export function useMergeMutation() {
  const queryClient = useQueryClient()
  return useMutation<MergeResult, MergeRequestError, MergeVariables>({
    mutationFn: ({ projectRef, branchId, direction, resolutions, hash, confirmed }) =>
      request<MergeResult>(mergeUrl(projectRef!, branchId!), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ direction, resolutions, hash, confirmed }),
      }),
    onSettled: async (_data, _error, { projectRef }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: branchKeys.list(projectRef) }),
        queryClient.invalidateQueries({ queryKey: socketBranchKeys.merges(projectRef) }),
      ])
    },
  })
}

export function useMergesQuery(projectRef: string | undefined) {
  return useQuery<MergeRecord[], MergeRequestError>({
    queryKey: socketBranchKeys.merges(projectRef),
    queryFn: () =>
      request<MergeRecord[]>(`${BASE_PATH}/api/platform/projects/${projectRef}/branches/merges`),
    enabled: !!projectRef,
  })
}

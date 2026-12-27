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
import type {
  PullRequestBranch,
  PullRequestSettings,
  SyncResult,
  WaitingPullRequest,
} from '@/lib/api/self-hosted/branching/pull-requests'
import { BASE_PATH } from '@/lib/constants'

export type { MergeDirection, MergePreview, MergeRecord, MergeResult, Resolution }

/** What a self-hosted server adds to a branch */
export type SocketBranch = Branch & {
  /** 'stack': its own database, sign-ins and files. 'schema': the older kind. */
  kind?: 'main' | 'stack' | 'schema'
  status_detail?: string | null
  merged_at?: string | null
  api_url?: string | null
  /** Set on a branch that was made for a GitHub pull request */
  pr_number?: number | null
  pr_url?: string | null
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
  github: (projectRef: string | undefined) => ['projects', projectRef, 'branch-github'] as const,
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

// A branch for each GitHub pull request

export type { PullRequestBranch, PullRequestSettings, SyncResult, WaitingPullRequest }

export type PullRequestOverview = {
  settings: PullRequestSettings | null
  branches: PullRequestBranch[]
  default_migrations_path: string
}

const githubUrl = (projectRef: string) =>
  `${BASE_PATH}/api/platform/projects/${projectRef}/branches/github`

export function usePullRequestBranchesQuery(projectRef: string | undefined) {
  return useQuery<PullRequestOverview, MergeRequestError>({
    queryKey: socketBranchKeys.github(projectRef),
    queryFn: () => request<PullRequestOverview>(githubUrl(projectRef!)),
    enabled: !!projectRef,
    // The server looks at GitHub once a minute; show what it found without a reload
    refetchInterval: 15000,
  })
}

export type PullRequestSettingsInput = {
  projectRef: string
  repo: string
  token?: string
  migrations_path?: string
  enabled?: boolean
  report_status?: boolean
  max_branches?: number
  auto_run_own?: boolean
}

export function usePullRequestSettingsMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    { settings: PullRequestSettings },
    MergeRequestError,
    PullRequestSettingsInput
  >({
    mutationFn: ({ projectRef, ...body }) =>
      request(githubUrl(projectRef), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    onSuccess: (_data, { projectRef }) =>
      queryClient.invalidateQueries({ queryKey: socketBranchKeys.github(projectRef) }),
  })
}

export function usePullRequestDisconnectMutation() {
  const queryClient = useQueryClient()
  return useMutation<unknown, MergeRequestError, { projectRef: string }>({
    mutationFn: ({ projectRef }) => request(githubUrl(projectRef), { method: 'DELETE' }),
    onSuccess: (_data, { projectRef }) =>
      queryClient.invalidateQueries({ queryKey: socketBranchKeys.github(projectRef) }),
  })
}

export function usePullRequestSyncMutation() {
  const queryClient = useQueryClient()
  return useMutation<SyncResult, MergeRequestError, { projectRef: string }>({
    mutationFn: ({ projectRef }) => request(`${githubUrl(projectRef)}/sync`, { method: 'POST' }),
    onSettled: async (_data, _error, { projectRef }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: socketBranchKeys.github(projectRef) }),
        queryClient.invalidateQueries({ queryKey: branchKeys.list(projectRef) }),
      ])
    },
  })
}

export function usePullRequestApproveMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    unknown,
    MergeRequestError,
    { projectRef: string; number: number; sha: string }
  >({
    mutationFn: ({ projectRef, number, sha }) =>
      request(`${githubUrl(projectRef)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number, sha }),
      }),
    onSuccess: (_data, { projectRef }) =>
      queryClient.invalidateQueries({ queryKey: socketBranchKeys.github(projectRef) }),
  })
}

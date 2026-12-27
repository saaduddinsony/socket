import { useQuery } from '@tanstack/react-query'

import { storageKeys } from './keys'
import { fetchGet } from '@/data/fetchers'
import { API_URL } from '@/lib/constants'
import type { ResponseError, UseCustomQueryOptions } from '@/types'

/** What a page shows of a table. Socket's own route: Supabase's API has none for one table. */
export type IcebergTable = {
  name: string
  columns: { name: string; type: string; required: boolean }[]
  partitionedBy: string[]
  rows: number | null
  sizeBytes: number | null
  files: number | null
  updatedAt: string
  versions: number
}

type IcebergTableVariables = {
  projectRef?: string
  warehouse?: string
  namespace: string
  table: string
}

async function getIcebergTable(
  { projectRef, warehouse, namespace, table }: IcebergTableVariables,
  signal?: AbortSignal
) {
  if (!projectRef) throw new Error('projectRef is required')
  if (!warehouse) throw new Error('warehouse is required')

  const [bucket, space, name] = [warehouse, namespace, table].map(encodeURIComponent)
  const response = await fetchGet<IcebergTable>(
    `${API_URL}/platform/storage/${projectRef}/analytics-buckets/${bucket}/namespaces/${space}/tables/${name}`,
    { abortSignal: signal }
  )
  if ('error' in response) throw response.error
  return response as IcebergTable
}

export const useIcebergNamespaceTableQuery = (
  variables: IcebergTableVariables,
  { enabled = true, ...options }: UseCustomQueryOptions<IcebergTable, ResponseError> = {}
) => {
  const { projectRef, warehouse } = variables
  return useQuery<IcebergTable, ResponseError>({
    queryKey: storageKeys.icebergNamespaceTable(variables),
    queryFn: ({ signal }) => getIcebergTable(variables, signal),
    enabled: enabled && typeof projectRef !== 'undefined' && typeof warehouse !== 'undefined',
    // Other programs write to these tables, so the page asks each time it opens
    staleTime: 0,
    ...options,
  })
}

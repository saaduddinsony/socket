export const storageKeys = {
  bucket: (projectRef: string | undefined, bucketId: string | undefined) =>
    ['projects', projectRef, 'buckets', bucketId] as const,
  buckets: (projectRef: string | undefined) => ['projects', projectRef, 'buckets'] as const,
  bucketsList: (
    projectRef: string | undefined,
    params: {
      limit?: number
      search?: string
      sortColumn?: string
      sortOrder?: string
    } = {}
  ) =>
    [
      'projects',
      projectRef,
      'buckets',
      'list',
      {
        limit: params.limit,
        search: params.search,
        sortColumn: params.sortColumn,
        sortOrder: params.sortOrder,
      },
    ] as const,
  bucketTypes: (projectRef: string | undefined) =>
    ['projects', projectRef, 'bucket-types'] as const,
  analyticsBuckets: (projectRef: string | undefined) =>
    ['projects', projectRef, 'analytics-buckets'] as const,
  vectorBuckets: (projectRef: string | undefined) =>
    ['projects', projectRef, 'vector-buckets'] as const,
  vectorBucket: (projectRef: string | undefined, vectorbucketName: string | undefined) =>
    ['projects', projectRef, 'vector-bucket', vectorbucketName] as const,
  vectorBucketsIndexes: (projectRef: string | undefined, vectorBucketName: string | undefined) =>
    ['projects', projectRef, 'vector-buckets', vectorBucketName, 'indexes'] as const,
  objects: (projectRef: string | undefined, bucketId: string, path: string) =>
    ['projects', projectRef, 'buckets', bucketId, 'objects', path] as const,
  /** Everything about old versions of files in one bucket */
  bucketVersions: (projectRef: string | undefined, bucketId: string | undefined) =>
    ['projects', projectRef, 'bucket-versions', bucketId] as const,
  archive: (projectRef: string | undefined) => ['projects', projectRef, 'archive'] as const,
  publicBucketsWithSelectPolicies: (projectRef: string | undefined, bucketId: string | undefined) =>
    ['projects', projectRef, 'public-buckets-with-select-policies', bucketId] as const,
  icebergNamespaces: ({ projectRef, warehouse }: { projectRef?: string; warehouse?: string }) =>
    [projectRef, 'warehouse', warehouse, 'namespaces'] as const,
  icebergNamespace: ({
    projectRef,
    warehouse,
    namespace,
  }: {
    projectRef?: string
    warehouse: string
    namespace: string
  }) => [projectRef, 'warehouse', warehouse, 'namespaces', namespace] as const,
  icebergNamespaceTables: ({
    projectRef,
    warehouse,
    namespace,
  }: {
    projectRef?: string
    warehouse?: string
    namespace?: string
  }) => [projectRef, 'warehouse', warehouse, 'namespaces', namespace, 'tables'] as const,
  // Not below the key of the namespace: that one is asked again after a table is deleted,
  // and would ask for the deleted table too
  icebergNamespaceTable: ({
    projectRef,
    warehouse,
    namespace,
    table,
  }: {
    projectRef?: string
    warehouse?: string
    namespace: string
    table: string
  }) => [projectRef, 'warehouse', warehouse, 'table', namespace, table] as const,
}

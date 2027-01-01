// Vector buckets and analytics buckets on a self-hosted project.
// Talks to pages/api/platform/storage/[ref]/{bucket-features,vector-buckets,analytics-buckets}.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { BucketFeatures } from "@/lib/api/self-hosted/storage-buckets";
import { BASE_PATH } from "@/lib/constants";

export type {
  BucketFeatures,
  BucketFeatureState,
} from "@/lib/api/self-hosted/storage-buckets";

export type VectorBucket = { vectorBucketName: string; creationTime?: number };
export type VectorIndex = {
  indexName: string;
  vectorBucketName?: string;
  dataType?: string;
  dimension?: number;
  distanceMetric?: string;
  creationTime?: number;
  metadataConfiguration?: { nonFilterableMetadataKeys?: string[] };
};
export type VectorRow = { key: string; metadata?: Record<string, unknown> };
export type AnalyticsBucket = {
  name: string;
  created_at?: string;
  updated_at?: string;
};
export type IcebergTable = { name: string; namespace: string[] };

export class BucketApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const segment = (value: string) => encodeURIComponent(value);

async function call<T>(
  ref: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(
    `${BASE_PATH}/api/platform/storage/${segment(ref)}/${path}`,
    {
      ...init,
      headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new BucketApiError(
      body?.error?.message ??
        body?.message ??
        `The request failed (${response.status})`,
      response.status,
    );
  }
  return body as T;
}

export const socketBucketKeys = {
  features: (ref?: string) => ["projects", ref, "bucket-features"] as const,
  vectorBuckets: (ref?: string) =>
    ["projects", ref, "socket-vector-buckets"] as const,
  vectorIndexes: (ref?: string, bucket?: string) =>
    ["projects", ref, "socket-vector-buckets", bucket, "indexes"] as const,
  vectorRows: (ref?: string, bucket?: string, index?: string) =>
    [
      "projects",
      ref,
      "socket-vector-buckets",
      bucket,
      "indexes",
      index,
      "vectors",
    ] as const,
  analyticsBuckets: (ref?: string) =>
    ["projects", ref, "socket-analytics-buckets"] as const,
  namespaces: (ref?: string, bucket?: string) =>
    [
      "projects",
      ref,
      "socket-analytics-buckets",
      bucket,
      "namespaces",
    ] as const,
};

export const useBucketFeaturesQuery = (ref?: string) =>
  useQuery({
    queryKey: socketBucketKeys.features(ref),
    queryFn: () => call<BucketFeatures>(ref!, "bucket-features"),
    enabled: !!ref,
    staleTime: 30_000,
  });

// --- vector buckets

export const useSocketVectorBucketsQuery = (ref?: string, enabled = true) =>
  useQuery({
    queryKey: socketBucketKeys.vectorBuckets(ref),
    queryFn: async () =>
      (await call<{ vectorBuckets: VectorBucket[] }>(ref!, "vector-buckets"))
        .vectorBuckets,
    enabled: !!ref && enabled,
  });

export const useSocketVectorIndexesQuery = (ref?: string, bucket?: string) =>
  useQuery({
    queryKey: socketBucketKeys.vectorIndexes(ref, bucket),
    queryFn: async () =>
      (
        await call<{ indexes: VectorIndex[] }>(
          ref!,
          `vector-buckets/${segment(bucket!)}/indexes`,
        )
      ).indexes,
    enabled: !!ref && !!bucket,
  });

export const useSocketVectorRowsQuery = (
  ref?: string,
  bucket?: string,
  index?: string,
) =>
  useQuery({
    queryKey: socketBucketKeys.vectorRows(ref, bucket, index),
    queryFn: () =>
      call<{ vectors: VectorRow[]; nextToken: string | null }>(
        ref!,
        `vector-buckets/${segment(bucket!)}/indexes/${segment(index!)}/vectors`,
      ),
    enabled: !!ref && !!bucket && !!index,
  });

export const useCreateVectorBucket = (ref?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (bucketName: string) =>
      call(ref!, "vector-buckets", {
        method: "POST",
        body: JSON.stringify({ bucketName }),
      }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.vectorBuckets(ref),
      }),
  });
};

export const useDeleteVectorBucket = (ref?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (bucketName: string) =>
      call(ref!, `vector-buckets/${segment(bucketName)}`, { method: "DELETE" }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.vectorBuckets(ref),
      }),
  });
};

export type CreateVectorIndexInput = {
  indexName: string;
  dimension: number;
  distanceMetric: "cosine" | "euclidean";
  nonFilterableMetadataKeys: string[];
};

export const useCreateVectorIndex = (ref?: string, bucket?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateVectorIndexInput) =>
      call(ref!, `vector-buckets/${segment(bucket!)}/indexes`, {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.vectorIndexes(ref, bucket),
      }),
  });
};

export const useDeleteVectorIndex = (ref?: string, bucket?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (indexName: string) =>
      call(
        ref!,
        `vector-buckets/${segment(bucket!)}/indexes/${segment(indexName)}`,
        {
          method: "DELETE",
        },
      ),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.vectorIndexes(ref, bucket),
      }),
  });
};

// --- analytics buckets

export const useSocketAnalyticsBucketsQuery = (ref?: string, enabled = true) =>
  useQuery({
    queryKey: socketBucketKeys.analyticsBuckets(ref),
    queryFn: async () =>
      (await call<{ data: AnalyticsBucket[] }>(ref!, "analytics-buckets")).data,
    enabled: !!ref && enabled,
  });

export const useCreateAnalyticsBucket = (ref?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (bucketName: string) =>
      call(ref!, "analytics-buckets", {
        method: "POST",
        body: JSON.stringify({ bucketName }),
      }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.analyticsBuckets(ref),
      }),
  });
};

export const useDeleteAnalyticsBucket = (ref?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (bucketName: string) =>
      call(ref!, `analytics-buckets/${segment(bucketName)}`, {
        method: "DELETE",
      }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.analyticsBuckets(ref),
      }),
  });
};

/** Every namespace of a bucket with its tables. */
export const useSocketNamespacesQuery = (ref?: string, bucket?: string) =>
  useQuery({
    queryKey: socketBucketKeys.namespaces(ref, bucket),
    queryFn: async () => {
      const base = `analytics-buckets/${segment(bucket!)}/namespaces`;
      const { data } = await call<{ data: { namespace: string[] }[] }>(
        ref!,
        base,
      );
      return Promise.all(
        data.map(async ({ namespace }) => {
          const name = namespace.join(".");
          const tables = await call<{ data: IcebergTable[] }>(
            ref!,
            `${base}/${segment(name)}/tables`,
          );
          return { name, tables: tables.data.map((table) => table.name) };
        }),
      );
    },
    enabled: !!ref && !!bucket,
  });

export const useCreateNamespace = (ref?: string, bucket?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (namespace: string) =>
      call(ref!, `analytics-buckets/${segment(bucket!)}/namespaces`, {
        method: "POST",
        body: JSON.stringify({ namespace }),
      }),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.namespaces(ref, bucket),
      }),
  });
};

export const useDeleteNamespace = (ref?: string, bucket?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (namespace: string) =>
      call(
        ref!,
        `analytics-buckets/${segment(bucket!)}/namespaces/${segment(namespace)}`,
        {
          method: "DELETE",
        },
      ),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.namespaces(ref, bucket),
      }),
  });
};

export const useDeleteIcebergTable = (ref?: string, bucket?: string) => {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, table }: { namespace: string; table: string }) =>
      call(
        ref!,
        `analytics-buckets/${segment(bucket!)}/namespaces/${segment(namespace)}/tables/${segment(table)}`,
        { method: "DELETE" },
      ),
    onSuccess: () =>
      client.invalidateQueries({
        queryKey: socketBucketKeys.namespaces(ref, bucket),
      }),
  });
};

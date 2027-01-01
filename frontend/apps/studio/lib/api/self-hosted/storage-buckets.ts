// Vector buckets and analytics buckets of the project a request is about.
//
// Both are features of the storage service. This module asks the project's own
// storage through its gateway address with the project's service key, the same
// way an app does with supabase-js, so the dashboard shows what an app would get.
import type { NextApiResponse } from "next";

import { currentStack, type ProjectStack } from "./project-stack";
import { stackClient } from "./stack-client";

export type BucketFeatureState =
  /** Works */
  | "on"
  /** The storage service of this project does not offer it */
  | "off"
  /** Only the default project has it so far */
  | "default-project-only"
  /** Storage did not answer, or answered something unexpected */
  | "unknown";

export type BucketFeatures = {
  vectors: { state: BucketFeatureState; message?: string };
  analytics: { state: BucketFeatureState; message?: string };
  /** What an app needs to connect to an analytics bucket. No secrets. */
  connection: {
    catalogUrl: string;
    s3Url: string;
    s3AccessKeyId: string;
    s3Region: string;
  };
};

type StorageLikeError = {
  message?: string;
  status?: number;
  statusCode?: number | string;
};

/** Storage answers a route it does not have with 404 and "Route POST:/x not found". */
export function isMissingRoute(
  error: StorageLikeError | null | undefined,
): boolean {
  if (!error) return false;
  const status = Number(error.status ?? error.statusCode);
  return (
    status === 404 && /^Route [A-Z]+:\S+ not found$/.test(error.message ?? "")
  );
}

/** Storage's answer when the feature is compiled in but its store is not set up. */
export function isFeatureNotEnabled(
  error: StorageLikeError | null | undefined,
): boolean {
  if (!error) return false;
  return /not (enabled|configured)/i.test(error.message ?? "");
}

/** The status and message to pass on to the dashboard for a storage error. */
export function storageErrorResponse(
  error: StorageLikeError | null | undefined,
): {
  status: number;
  message: string;
} {
  const status = Number(error?.status ?? error?.statusCode);
  const message =
    error?.message?.trim() || "The storage service did not answer";
  if (isMissingRoute(error)) {
    return {
      status: 404,
      message: "The storage service of this project does not offer this",
    };
  }
  // Only client errors keep their status. Anything else is the storage service failing.
  if (Number.isInteger(status) && status >= 400 && status < 500)
    return { status, message };
  return { status: 502, message };
}

export function sendStorageError(
  res: NextApiResponse,
  error: StorageLikeError | null | undefined,
) {
  const { status, message } = storageErrorResponse(error);
  return res.status(status).json({ error: { message } });
}

/**
 * Bucket, index, namespace and table names end up in addresses and in SQL
 * identifiers inside storage. Storage checks them too; this keeps obviously
 * wrong input from travelling that far.
 */
export function isResourceName(
  value: unknown,
  { max = 63 }: { max?: number } = {},
): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= max &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  );
}

export function firstParam(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function bucketConnection(
  stack: ProjectStack,
): BucketFeatures["connection"] {
  const base = stack.publicUrl.replace(/\/+$/, "");
  return {
    catalogUrl: `${base}/storage/v1/iceberg`,
    s3Url: `${base}/storage/v1/s3`,
    // Storage signs S3 requests for one tenant; self-hosted that is TENANT_ID
    s3AccessKeyId: process.env.STORAGE_TENANT_ID || "stub",
    s3Region: process.env.STORAGE_REGION || "stub",
  };
}

/** Finds out, by asking storage, which bucket types this project can use. */
export async function getBucketFeatures(): Promise<BucketFeatures> {
  const stack = currentStack();
  const client = stackClient();

  const vectors: BucketFeatures["vectors"] = { state: "unknown" };
  try {
    const { error } = await client.storage.vectors.listBuckets({
      maxResults: 1,
    });
    if (!error) vectors.state = "on";
    else if (isMissingRoute(error) || isFeatureNotEnabled(error))
      vectors.state = "off";
    else vectors.message = error.message;
  } catch (error: any) {
    vectors.message = error?.message;
  }

  const analytics: BucketFeatures["analytics"] = { state: "unknown" };
  if (stack.kind !== "default") {
    analytics.state = "default-project-only";
  } else {
    try {
      const { error } = await client.storage.analytics.listBuckets({
        limit: 1,
      });
      if (!error) analytics.state = "on";
      else if (isMissingRoute(error) || isFeatureNotEnabled(error))
        analytics.state = "off";
      else analytics.message = error.message;
    } catch (error: any) {
      analytics.message = error?.message;
    }
  }

  return { vectors, analytics, connection: bucketConnection(stack) };
}

export const VECTOR_DISTANCE_METRICS = ["cosine", "euclidean"] as const;
/** pgvector indexes vectors of up to 4000 dimensions in the half-precision type storage uses */
export const VECTOR_MAX_DIMENSION = 4000;

export type CreateIndexInput = {
  indexName: string;
  dimension: number;
  distanceMetric: (typeof VECTOR_DISTANCE_METRICS)[number];
  nonFilterableMetadataKeys: string[];
};

/** Reads the body of "create index". Returns a message when it is not usable. */
export function parseCreateIndexBody(
  body: any,
): CreateIndexInput | { error: string } {
  const indexName = body?.indexName;
  if (!isResourceName(indexName)) {
    return {
      error:
        "An index name has 1 to 63 letters, digits, dots, dashes and underscores",
    };
  }
  const dimension = Number(body?.dimension);
  if (
    !Number.isInteger(dimension) ||
    dimension < 1 ||
    dimension > VECTOR_MAX_DIMENSION
  ) {
    return {
      error: `The dimension is a whole number from 1 to ${VECTOR_MAX_DIMENSION}`,
    };
  }
  const distanceMetric = body?.distanceMetric;
  if (!VECTOR_DISTANCE_METRICS.includes(distanceMetric)) {
    return {
      error: `The distance metric is one of: ${VECTOR_DISTANCE_METRICS.join(", ")}`,
    };
  }
  // The dashboard's form calls them metadataKeys; supabase-js calls them nonFilterableMetadataKeys
  const keys = body?.nonFilterableMetadataKeys ?? body?.metadataKeys ?? [];
  if (
    !Array.isArray(keys) ||
    keys.some((key) => typeof key !== "string" || !key.trim())
  ) {
    return { error: "Metadata keys are a list of names" };
  }
  return {
    indexName,
    dimension,
    distanceMetric,
    nonFilterableMetadataKeys: [
      ...new Set(keys.map((key: string) => key.trim())),
    ],
  };
}

/** The Iceberg client throws; its errors carry storage's answer in `details`. */
export function icebergErrorOf(error: any): StorageLikeError {
  const details = error?.details;
  const message =
    details?.error?.message ??
    details?.message ??
    error?.message ??
    "The catalog did not answer";
  return { status: error?.status, message: String(message) };
}

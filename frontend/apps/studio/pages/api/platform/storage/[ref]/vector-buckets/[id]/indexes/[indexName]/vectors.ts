import { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { stackClient } from "@/lib/api/self-hosted/stack-client";
import {
  firstParam,
  isResourceName,
  sendStorageError,
} from "@/lib/api/self-hosted/storage-buckets";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

/** One page of an index's vectors: keys and metadata, never the numbers themselves. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const name = firstParam(req.query.id);
  const indexName = firstParam(req.query.indexName);
  if (!isResourceName(name) || !isResourceName(indexName)) {
    return res
      .status(400)
      .json({ error: { message: "That is not a bucket or index name" } });
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res
      .status(405)
      .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
  const nextToken = firstParam(req.query.nextToken) || undefined;
  const { data, error } = await stackClient()
    .storage.vectors.from(name)
    .index(indexName)
    .listVectors({
      maxResults: 50,
      returnMetadata: true,
      returnData: false,
      nextToken,
    });
  if (error) return sendStorageError(res, error);
  return res
    .status(200)
    .json({ vectors: data?.vectors ?? [], nextToken: data?.nextToken ?? null });
}

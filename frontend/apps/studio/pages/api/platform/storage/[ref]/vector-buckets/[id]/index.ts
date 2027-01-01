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

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const name = firstParam(req.query.id);
  if (!isResourceName(name)) {
    return res
      .status(400)
      .json({ error: { message: "That is not a bucket name" } });
  }
  const vectors = stackClient().storage.vectors;

  switch (req.method) {
    case "GET": {
      const { data, error } = await vectors.getBucket(name);
      if (error) return sendStorageError(res, error);
      return res.status(200).json(data?.vectorBucket);
    }
    case "DELETE": {
      // Storage refuses to delete a bucket that still has indexes. The dashboard asks
      // the person to type the bucket's name first, so the indexes go with it.
      const bucket = vectors.from(name);
      let nextToken: string | undefined;
      do {
        const { data, error } = await bucket.listIndexes({
          maxResults: 500,
          nextToken,
        });
        if (error) return sendStorageError(res, error);
        for (const index of data?.indexes ?? []) {
          const removed = await bucket.deleteIndex(index.indexName);
          if (removed.error) return sendStorageError(res, removed.error);
        }
        nextToken = data?.nextToken;
      } while (nextToken);
      const { error } = await vectors.deleteBucket(name);
      if (error) return sendStorageError(res, error);
      return res.status(200).json({ name });
    }
    default:
      res.setHeader("Allow", ["GET", "DELETE"]);
      return res
        .status(405)
        .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
}

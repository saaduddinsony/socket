import { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { stackClient } from "@/lib/api/self-hosted/stack-client";
import {
  firstParam,
  isResourceName,
  parseCreateIndexBody,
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
  const bucket = stackClient().storage.vectors.from(name);

  switch (req.method) {
    case "GET": {
      const indexes = [];
      let nextToken: string | undefined;
      do {
        const { data, error } = await bucket.listIndexes({
          maxResults: 500,
          nextToken,
        });
        if (error) return sendStorageError(res, error);
        // The list has names only. The page shows size and metric too.
        for (const item of data?.indexes ?? []) {
          const detail = await bucket.getIndex(item.indexName);
          indexes.push(detail.data?.index ?? item);
        }
        nextToken = data?.nextToken;
      } while (nextToken);
      return res.status(200).json({ indexes });
    }
    case "POST": {
      const input = parseCreateIndexBody(req.body);
      if ("error" in input)
        return res.status(400).json({ error: { message: input.error } });
      const { error } = await bucket.createIndex({
        indexName: input.indexName,
        dataType: "float32",
        dimension: input.dimension,
        distanceMetric: input.distanceMetric,
        ...(input.nonFilterableMetadataKeys.length > 0
          ? {
              metadataConfiguration: {
                nonFilterableMetadataKeys: input.nonFilterableMetadataKeys,
              },
            }
          : {}),
      });
      if (error) return sendStorageError(res, error);
      return res.status(200).json({ name: input.indexName });
    }
    default:
      res.setHeader("Allow", ["GET", "POST"]);
      return res
        .status(405)
        .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
}

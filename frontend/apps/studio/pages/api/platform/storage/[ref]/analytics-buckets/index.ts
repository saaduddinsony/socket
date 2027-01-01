import { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { stackClient } from "@/lib/api/self-hosted/stack-client";
import {
  isResourceName,
  sendStorageError,
} from "@/lib/api/self-hosted/storage-buckets";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const analytics = stackClient().storage.analytics;

  switch (req.method) {
    case "GET": {
      const { data, error } = await analytics.listBuckets({
        sortColumn: "name",
        sortOrder: "asc",
      });
      if (error) return sendStorageError(res, error);
      return res.status(200).json({ data: data ?? [] });
    }
    case "POST": {
      const name = req.body?.bucketName;
      if (!isResourceName(name)) {
        return res.status(400).json({
          error: {
            message:
              "A bucket name has 1 to 63 letters, digits, dots, dashes and underscores",
          },
        });
      }
      const { data, error } = await analytics.createBucket(name);
      if (error) return sendStorageError(res, error);
      return res.status(200).json(data);
    }
    default:
      res.setHeader("Allow", ["GET", "POST"]);
      return res
        .status(405)
        .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
}

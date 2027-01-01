import { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { stackClient } from "@/lib/api/self-hosted/stack-client";
import {
  firstParam,
  icebergErrorOf,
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
  const catalog = stackClient().storage.analytics.from(name);

  try {
    switch (req.method) {
      case "GET":
        return res.status(200).json({ data: await catalog.listNamespaces() });
      case "POST": {
        const namespace = req.body?.namespace;
        if (!isResourceName(namespace)) {
          return res.status(400).json({
            error: {
              message:
                "A namespace has 1 to 63 letters, digits, dots, dashes and underscores",
            },
          });
        }
        return res
          .status(200)
          .json(await catalog.createNamespace({ namespace: [namespace] }));
      }
      default:
        res.setHeader("Allow", ["GET", "POST"]);
        return res
          .status(405)
          .json({ error: { message: `Method ${req.method} Not Allowed` } });
    }
  } catch (error) {
    return sendStorageError(res, icebergErrorOf(error));
  }
}

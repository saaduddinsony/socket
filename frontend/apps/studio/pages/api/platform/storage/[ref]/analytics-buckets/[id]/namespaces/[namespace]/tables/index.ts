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
  const namespace = firstParam(req.query.namespace);
  if (!isResourceName(name) || !isResourceName(namespace)) {
    return res
      .status(400)
      .json({ error: { message: "That is not a bucket or namespace name" } });
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res
      .status(405)
      .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
  try {
    const tables = await stackClient()
      .storage.analytics.from(name)
      .listTables({ namespace: [namespace] });
    return res.status(200).json({ data: tables });
  } catch (error) {
    return sendStorageError(res, icebergErrorOf(error));
  }
}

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
  const table = firstParam(req.query.table);
  if (
    !isResourceName(name) ||
    !isResourceName(namespace) ||
    !isResourceName(table)
  ) {
    return res
      .status(400)
      .json({
        error: { message: "That is not a bucket, namespace or table name" },
      });
  }
  if (req.method !== "DELETE") {
    res.setHeader("Allow", ["DELETE"]);
    return res
      .status(405)
      .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
  try {
    // purge: the table's files go too, not only its entry in the catalog
    await stackClient()
      .storage.analytics.from(name)
      .dropTable({ namespace: [namespace], name: table }, { purge: true });
    return res.status(200).json({ name: table });
  } catch (error) {
    return sendStorageError(res, icebergErrorOf(error));
  }
}

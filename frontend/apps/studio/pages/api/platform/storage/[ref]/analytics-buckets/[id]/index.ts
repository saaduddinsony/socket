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
  if (req.method !== "DELETE") {
    res.setHeader("Allow", ["DELETE"]);
    return res
      .status(405)
      .json({ error: { message: `Method ${req.method} Not Allowed` } });
  }
  const analytics = stackClient().storage.analytics;

  // Storage refuses to delete a bucket that still has tables, and would leave their
  // files behind. The dashboard asks the person to type the bucket's name first, so
  // every table (with its files) and namespace goes with it.
  try {
    const catalog = analytics.from(name);
    for (const { namespace } of await catalog.listNamespaces()) {
      for (const table of await catalog.listTables({ namespace })) {
        await catalog.dropTable(table, { purge: true });
      }
      await catalog.dropNamespace({ namespace });
    }
  } catch (error) {
    return sendStorageError(res, icebergErrorOf(error));
  }

  const { data, error } = await analytics.deleteBucket(name);
  if (error) return sendStorageError(res, error);
  return res.status(200).json(data);
}

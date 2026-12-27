import type { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import {
  one,
  ownerOf,
  refuseMethod,
  sendFailure,
} from "@/lib/api/self-hosted/copilot/http";
import { deleteSession } from "@/lib/api/self-hosted/copilot/store";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "DELETE") return refuseMethod(req, res, ["DELETE"]);
  try {
    await deleteSession(await ownerOf(req), one(req.query.sessionId));
    return res.status(200).json({ success: true });
  } catch (error) {
    return sendFailure(res, error);
  }
}

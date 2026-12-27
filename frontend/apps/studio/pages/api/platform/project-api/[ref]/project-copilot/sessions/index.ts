import type { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import {
  ownerOf,
  refuseMethod,
  sendFailure,
} from "@/lib/api/self-hosted/copilot/http";
import { currentSession } from "@/lib/api/self-hosted/copilot/store";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

/** The chat of this person in this project. There is one at a time; a new one replaces it. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET" && req.method !== "POST")
    return refuseMethod(req, res, ["GET", "POST"]);
  try {
    const session = await currentSession(await ownerOf(req));
    return res
      .status(200)
      .json(req.method === "GET" ? { session } : { id: session.id });
  } catch (error) {
    return sendFailure(res, error);
  }
}

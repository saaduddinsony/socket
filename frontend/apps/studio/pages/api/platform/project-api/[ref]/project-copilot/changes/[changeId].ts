import type { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { decideChange } from "@/lib/api/self-hosted/copilot/changes";
import { CopilotError } from "@/lib/api/self-hosted/copilot/copilot-error";
import {
  one,
  ownerOf,
  refuseMethod,
  sendFailure,
} from "@/lib/api/self-hosted/copilot/http";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

/** The press of Run or Dismiss on a change that Project Copilot proposed. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return refuseMethod(req, res, ["POST"]);
  try {
    const decision = req.body?.decision;
    if (decision !== "run" && decision !== "dismiss") {
      throw new CopilotError(400, "refused", "decision must be run or dismiss");
    }
    const change = await decideChange(
      req,
      await ownerOf(req),
      one(req.query.changeId),
      decision,
    );
    return res.status(200).json({ change });
  } catch (error) {
    return sendFailure(res, error);
  }
}

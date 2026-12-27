import type { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { CopilotError } from "@/lib/api/self-hosted/copilot/copilot-error";
import {
  failureOf,
  one,
  refuseMethod,
  sendFailure,
} from "@/lib/api/self-hosted/copilot/http";
import { getModels, type Models } from "@/lib/api/self-hosted/copilot/model";
import { getSettings, saveSettings } from "@/lib/api/self-hosted/copilot/store";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

/** Which model answers, and whether it may read rows. Changing it is for administrators. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const ref = one(req.query.ref) || "default";
  try {
    if (req.method === "GET") {
      const settings = await getSettings(ref);
      let known: Models = { models: [], auto: null };
      let problem: { code: string; message: string } | null = null;
      try {
        known = await getModels();
      } catch (error) {
        const { code, message } = failureOf(error);
        problem = { code, message };
      }
      return res.status(200).json({ ...settings, ...known, problem });
    }
    if (req.method === "PATCH") {
      const { model, read_rows } = req.body ?? {};
      if (read_rows !== undefined && typeof read_rows !== "boolean") {
        throw new CopilotError(
          400,
          "refused",
          "read_rows must be true or false",
        );
      }
      if (model !== undefined && model !== "auto") {
        const { models } = await getModels();
        if (!models.some(({ id }) => id === model)) {
          throw new CopilotError(
            400,
            "refused",
            "This model is not in the list",
          );
        }
      }
      return res
        .status(200)
        .json(await saveSettings(ref, { model, read_rows }));
    }
    return refuseMethod(req, res, ["GET", "PATCH"]);
  } catch (error) {
    return sendFailure(res, error);
  }
}

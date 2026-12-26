import { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

// A self-hosted server sets its JWT secret in its environment, so there is never a
// rotation in progress. Without this answer the API Keys page waits on a 404 and
// never shows the keys.
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res
      .status(405)
      .json({
        data: null,
        error: { message: `Method ${req.method} Not Allowed` },
      });
  }

  return res.status(200).json({ update_status: null });
}

import type { NextApiRequest, NextApiResponse } from "next";

import apiWrapper from "@/lib/api/apiWrapper";
import { answer, type ChatEvent } from "@/lib/api/self-hosted/copilot/chat";
import {
  failureOf,
  one,
  ownerOf,
  refuseMethod,
  sendFailure,
} from "@/lib/api/self-hosted/copilot/http";
import { requestRole } from "@/lib/api/self-hosted/team/request";

export default (req: NextApiRequest, res: NextApiResponse) =>
  apiWrapper(req, res, handler);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return refuseMethod(req, res, ["POST"]);

  // Closing the page or pressing Stop ends the call of the model too
  const stop = new AbortController();
  res.on("close", () => stop.abort());
  const send = (
    event: ChatEvent | { event: "error"; code: string; error: string },
  ) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  try {
    await answer({
      owner: await ownerOf(req),
      role: requestRole(req),
      sessionId: one(req.query.sessionId),
      message: typeof req.body?.message === "string" ? req.body.message : "",
      signal: stop.signal,
      onStart: () =>
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          // Compressed, it would reach the browser only when it is over
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
        }),
      send,
    });
  } catch (error) {
    if (stop.signal.aborted) return res.end();
    if (!res.headersSent) return sendFailure(res, error);
    const { code, message } = failureOf(error);
    send({ event: "error", code, error: message });
  }
  res.end();
}

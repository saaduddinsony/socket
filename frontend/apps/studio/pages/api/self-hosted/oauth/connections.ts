import type { NextApiRequest, NextApiResponse } from "next";

import { publicIdOfProjectRef } from "@/lib/api/self-hosted/metadata";
import { approvalStillStands } from "@/lib/api/self-hosted/oauth/approver";
import {
  listConnections,
  revokeConnection,
} from "@/lib/api/self-hosted/oauth/store";
import { SCOPE_WRITE } from "@/lib/api/self-hosted/oauth/urls";
import { IS_PLATFORM } from "@/lib/constants";

/** Behind the dashboard login: the apps that are connected, and ending a connection. */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (IS_PLATFORM)
    return res.status(404).json({ error: { message: "Not found" } });
  res.setHeader("Cache-Control", "no-store");

  try {
    if (req.method === "GET") {
      // Without those made under a dashboard login that has changed since: already dead
      const live = (await listConnections()).filter((row) =>
        approvalStillStands(row.approver_stamp),
      );
      // A connection belongs to the internal ID, people know the other one
      const refs = [...new Set(live.map((row) => row.project_ref))];
      const publicIds = new Map(
        await Promise.all(
          refs.map(
            async (ref) => [ref, await publicIdOfProjectRef(ref)] as const,
          ),
        ),
      );
      const connections = live.map((row) => ({
        id: Number(row.id),
        app_name: row.client_name,
        app_kind: row.client_kind,
        app_host: row.client_host,
        project_ref: publicIds.get(row.project_ref) ?? row.project_ref,
        access: row.scopes.includes(SCOPE_WRITE) ? "write" : "read",
        approved_by: row.approver_label ?? row.approved_by,
        created_at: row.activated_at ?? row.created_at,
        last_used_at: row.last_used_at,
        expires_at: row.expires_at ?? null,
      }));
      return res.status(200).json(connections);
    }

    if (req.method === "DELETE") {
      const id = Array.isArray(req.query.id) ? req.query.id[0] : req.query.id;
      if (!id || !(await revokeConnection(id))) {
        return res
          .status(404)
          .json({ error: { message: "No such connection" } });
      }
      return res.status(200).json({ id: Number(id) });
    }
  } catch (error) {
    console.error("Connected apps failed:", error);
    return res
      .status(500)
      .json({ error: { message: "Could not read the connected apps" } });
  }

  res.setHeader("Allow", "GET, DELETE");
  return res
    .status(405)
    .json({ error: { message: `Method ${req.method} Not Allowed` } });
}

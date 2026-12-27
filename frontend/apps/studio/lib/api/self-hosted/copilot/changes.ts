// Runs a change that Project Copilot proposed, after the person pressed Run.
//
// The request names the change and nothing else: what runs is the SQL that was kept when it was
// shown. It runs as the owner of the project's database, as SQL in the SQL Editor does, and what
// the database answers is what the person and the model get to see.

import type { NextApiRequest } from "next";

import { executeProjectSql } from "../project-role";
import { ruleFor } from "../team/access-rules";
import { audit, callerFromRequest, requestRole } from "../team/request";
import { atLeast } from "../team/roles";
import { PgMetaDatabaseError } from "../types";
import { CopilotError } from "./copilot-error";
import {
  type Change,
  type ChangeResult,
  finishChange,
  type Owner,
  takeChange,
} from "./store";

const KEPT_ROWS = 20;
const MAX_VALUE = 500;

/** The first rows, short enough to keep with the chat */
export function keptRows(rows: unknown): ChangeResult {
  const list = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  return {
    rowCount: list.length,
    rows: list.slice(0, KEPT_ROWS).map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => {
          const text =
            typeof value === "string" ? value : JSON.stringify(value);
          return [
            column,
            text && text.length > MAX_VALUE
              ? `${text.slice(0, MAX_VALUE)}…`
              : value,
          ];
        }),
      ),
    ),
  };
}

export async function decideChange(
  req: NextApiRequest,
  owner: Owner,
  changeId: string,
  decision: "run" | "dismiss",
): Promise<Change> {
  if (decision === "dismiss") return takeChange(owner, changeId, "dismissed");

  // The role of right now, which may be lower than when the change was proposed
  const need = ruleFor(
    "POST",
    `/api/platform/pg-meta/${owner.projectRef}/query`,
  );
  if (!need || !("min" in need) || !atLeast(requestRole(req), need.min)) {
    throw new CopilotError(
      403,
      "refused",
      "Your role in this project cannot run SQL.",
    );
  }

  const change = await takeChange(owner, changeId, "running");
  let result: ChangeResult;
  try {
    const { data, error } = await executeProjectSql({ query: change.sql });
    if (error) {
      const text =
        error instanceof PgMetaDatabaseError
          ? error.formattedError
          : error.message;
      result = { error: text || error.message };
    } else {
      result = keptRows(data);
    }
  } catch (error) {
    // The database may have done it before the connection broke, so this claims neither
    console.error("Project Copilot could not finish a change:", error);
    result = {
      error:
        "The connection broke before the answer came. Look whether it ran before you try again.",
      unsure: true,
    };
  }
  const failed = result.error !== undefined;
  audit(req, await callerFromRequest(req).catch(() => null), {
    action: "sql.run",
    status: failed ? 400 : 200,
    projectRef: owner.projectRef,
    detail: { sql: change.sql.slice(0, 500), by: "Project Copilot" },
  });
  return finishChange(changeId, failed ? "failed" : "done", result);
}

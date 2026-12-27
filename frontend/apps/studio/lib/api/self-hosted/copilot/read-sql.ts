// The one place where Project Copilot reads rows. The query runs as the login that can only
// read, inside a subquery, so it is one SELECT whatever it says. The words below keep it out
// of what a project's owner may read but an assistant has no use for: Socket's own records,
// where the first project's database also lists the other projects, and stored secrets.

import { assertReadOnlyAccess } from "../read-only-access";
import { executeProjectSql } from "../project-role";
import { CopilotError } from "./copilot-error";

const MAX_SQL = 10_000;
export const MAX_ROWS = 50;

const refuse = (message: string) => new CopilotError(400, "refused", message);

const OUT_OF_REACH =
  /_socket_|socket_metadata|\bvault\b|decrypted_secrets|ai_provider_keys|pg_authid|pg_shadow|pg_user_mapping|refresh_tokens|one_time_tokens|flow_state|mfa_factors|pg_stat_activity/i;

/** Functions that build SQL from text, or reach files, settings or other servers */
const NOT_A_READ =
  /\b(query_to_xml\w*|table_to_xml\w*|schema_to_xml\w*|database_to_xml\w*|cursor_to_xml\w*|dblink\w*|set_config|current_setting|pg_read_\w+|pg_ls_\w+|pg_sleep\w*|pg_terminate_backend|pg_cancel_backend|lo_\w+|http\w*|net\.\w+|xpath_table)\s*\(/i;

/** The query that is run for `sql`, or a refusal that the model can read. */
export function wrapRead(sql: unknown): string {
  if (typeof sql !== "string" || !sql.trim())
    throw refuse('Send one SELECT statement in "sql".');
  if (sql.length > MAX_SQL) throw refuse("This query is too long.");
  const query = sql.trim().replace(/;\s*$/, "");
  // Without comments, because a comment can stand in the middle of a name
  const plain = query
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
  if (!/^\s*(select|with|values|table)\b/i.test(plain)) {
    throw refuse("Only a SELECT can be read. For a change use propose_change.");
  }
  if (/\bU&"/i.test(plain)) throw refuse("Write names without escapes.");
  if (OUT_OF_REACH.test(plain)) {
    throw refuse(
      "This query asks for Socket's own records or for stored secrets.",
    );
  }
  const called = NOT_A_READ.exec(plain);
  if (called) throw refuse(`The function ${called[1]} cannot be used here.`);
  return `SELECT * FROM (\n${query}\n) AS asked LIMIT ${MAX_ROWS + 1}`;
}

export async function readRows(
  sql: unknown,
): Promise<Record<string, unknown>[]> {
  const query = wrapRead(sql);
  await assertReadOnlyAccess();
  const { data, error } = await executeProjectSql<Record<string, unknown>>({
    query,
    readOnly: true,
  });
  if (error) throw refuse(error.message);
  return data;
}

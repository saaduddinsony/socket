// What a copy keeps in the database is worth nothing to someone
// who can only change the database. This runs with a real key, see server-keys.ts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("./query", () => ({ executeQuery }));
vi.mock("./metadata", () => ({
  projectSecretPurpose: (ref: string, column: string) =>
    `project:${ref}:${column}`,
}));

import {
  copyFunctions,
  createFunction,
  runtimeDocument,
  setSecrets,
} from "./functions/store";
import {
  currentDatabaseMark,
  ensureServerKeys,
  forgetServerKeysForTests,
  markRecordsProtected,
} from "./server-keys";

let dir: string;
let answers: [RegExp, (parameters: any[]) => unknown[]][];
const on = (query: RegExp, answer: (parameters: any[]) => unknown[]) =>
  answers.unshift([query, answer]);

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sealed-features-"));
  answers = [];
  vi.stubEnv("SOCKET_BACKUP_DIR", dir);
  vi.stubEnv("PG_META_CRYPTO_KEY", "an-env-key-of-more-than-16-characters");
  executeQuery.mockImplementation(async ({ query, parameters = [] }: any) => ({
    data:
      answers.find(([pattern]) => pattern.test(query))?.[1](parameters) ?? [],
  }));
  forgetServerKeysForTests();
  await ensureServerKeys();
  markRecordsProtected(currentDatabaseMark());
});
afterEach(() => {
  forgetServerKeysForTests();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("functions of a copy", () => {
  it("run in the copy with their secrets, without what Studio did not save", async () => {
    const functions: any[] = [];
    const secrets: any[] = [];
    on(
      /FROM _socket_metadata.functions\s+WHERE project_ref = \$1( AND slug)?/,
      ([ref, slug]) =>
        functions.filter(
          (row) => row.project_ref === ref && (!slug || row.slug === slug),
        ),
    );
    on(/SELECT name, value FROM _socket_metadata.function_secrets/, ([ref]) =>
      secrets.filter((row) => row.project_ref === ref),
    );
    on(/INSERT INTO _socket_metadata.functions \(/, (given) => {
      const [
        project_ref,
        slug,
        name,
        verify_jwt,
        entrypoint,
        files,
        signature,
      ] = given;
      const row = {
        project_ref,
        slug,
        name,
        verify_jwt,
        entrypoint,
        signature,
        version: 1,
      };
      functions.push({ ...row, files: JSON.parse(files) });
      return [row];
    });
    on(
      /INSERT INTO _socket_metadata.function_secrets/,
      ([project_ref, rows]) => {
        secrets.push(
          ...JSON.parse(rows).map((row: object) => ({ project_ref, ...row })),
        );
        return [];
      },
    );
    on(/WITH code AS/, ([, project_ref, code, sealed]) => {
      functions.push(
        ...JSON.parse(code).map((row: object) => ({
          ...row,
          project_ref,
          version: 1,
        })),
      );
      secrets.push(
        ...JSON.parse(sealed).map((row: object) => ({ ...row, project_ref })),
      );
      return [];
    });

    await createFunction("shop", {
      slug: "hello",
      files: { "index.ts": "Deno.serve(() => 1)" },
    });
    await setSecrets("shop", [{ name: "TOKEN", value: "secret-value" }]);
    functions.push({ ...functions[0], slug: "planted" });

    await copyFunctions("shop", "copy");
    const document = await runtimeDocument("copy", "etag");
    expect(document.functions.map((row) => row.slug)).toEqual(["hello"]);
    expect(document.secrets).toEqual({ TOKEN: "secret-value" });
    const schedules = executeQuery.mock.calls.find(([{ query }]) =>
      /WITH code AS/.test(query),
    );
    expect(schedules![0].query).toMatch(/SELECT \$2, slug, cron, body, FALSE/);
  });
});

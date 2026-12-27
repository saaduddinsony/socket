import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn(), kind: "default" }));
vi.mock("./query", () => ({ executeQuery: mocks.executeQuery }));
vi.mock("./project-stack", () => ({
  currentStack: () => ({ ref: "one", kind: mocks.kind }),
}));

import {
  executeProjectSql,
  forgetProjectRoleForTests,
  handOverNow,
} from "./project-role";
import {
  CRON_JOBS_SQL,
  HAND_OVER_SQL,
  isReserved,
  KEEP_DATABASE_SQL,
  PREPARE_SQL,
  reserveSql,
  REVOKE_WRITERS_SQL,
  STATUS_SQL,
  TAKE_CRON_JOBS_SQL,
} from "./project-role-sql";

const RESERVED = "pg_read_server_files, supabase_admin";
const ready = {
  prepared: true,
  reserved: `${RESERVED}, pg_write_all_data`,
  writers: false,
  owned: false,
  cron: false,
  ownsDatabase: false,
};
let status: Record<string, unknown>;

/** What ran, in order, without the questions about the state */
const ran = () =>
  mocks.executeQuery.mock.calls
    .map(([options]) => options)
    .filter(({ query }) => query !== STATUS_SQL && query !== CRON_JOBS_SQL);

beforeEach(() => {
  vi.clearAllMocks();
  forgetProjectRoleForTests();
  mocks.kind = "default";
  status = { ...ready };
  mocks.executeQuery.mockImplementation(
    async ({ query }: { query: string }) => {
      if (query === STATUS_SQL) return { data: [status], error: undefined };
      if (query === CRON_JOBS_SQL)
        return { data: [{ found: true }], error: undefined };
      if (query.startsWith("ALTER SYSTEM"))
        status = { ...status, reserved: ready.reserved };
      return { data: [{ done: true }], error: undefined };
    },
  );
});

describe("SQL of a project's owner", () => {
  it("never runs as the superuser", async () => {
    const { data } = await executeProjectSql({
      query: "select 1",
      parameters: [2],
    });
    expect(data).toEqual([{ done: true }]);
    expect(ran()).toEqual([
      { query: "select 1", parameters: [2], asOwner: true },
    ]);
  });

  it("does not get the database ready for SQL that only reads", async () => {
    await executeProjectSql({ query: "select 1", readOnly: true });
    expect(mocks.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("gets the database of an older version ready first, once", async () => {
    status = {
      prepared: false,
      reserved: RESERVED,
      writers: true,
      owned: true,
      cron: true,
      ownsDatabase: true,
    };
    await Promise.all([
      executeProjectSql({ query: "select 1" }),
      executeProjectSql({ query: "select 2" }),
    ]);
    expect(ran().map(({ query }) => query)).toEqual([
      PREPARE_SQL,
      reserveSql(RESERVED),
      "SELECT pg_catalog.pg_reload_conf()",
      REVOKE_WRITERS_SQL,
      KEEP_DATABASE_SQL,
      HAND_OVER_SQL,
      TAKE_CRON_JOBS_SQL,
      "select 1",
      "select 2",
    ]);
  });

  it("leaves the database of a project of its own to its owner", async () => {
    mocks.kind = "stack";
    status = { ...ready, ownsDatabase: true };
    await executeProjectSql({ query: "select 1" });
    expect(ran()).toHaveLength(1);
  });

  it("runs nothing while the database cannot be made ready, and tries again", async () => {
    status = { ...ready, reserved: "" };
    const { error } = await executeProjectSql({ query: "select 1" });
    expect(error).toMatchObject({ statusCode: 503 });
    expect(ran()).toEqual([]);
    status = { ...ready };
    expect(
      (await executeProjectSql({ query: "select 1" })).error,
    ).toBeUndefined();
  });

  it("looks again at once after an import", async () => {
    await executeProjectSql({ query: "select 1" });
    status = { ...ready, owned: true };
    await handOverNow();
    expect(ran().at(-1)).toEqual({ query: HAND_OVER_SQL });
  });
});

describe("the list of rights that nobody can give away", () => {
  it("gets one more entry and keeps the others", () => {
    expect(reserveSql(RESERVED)).toBe(
      `ALTER SYSTEM SET supautils.reserved_memberships = '${RESERVED}, pg_write_all_data'`,
    );
    expect(isReserved(RESERVED)).toBe(false);
    expect(isReserved(ready.reserved)).toBe(true);
  });
});

describe("Socket's own tables", () => {
  it("are given to nobody by any part of Studio", () => {
    const files = (readdirSync(__dirname, { recursive: true }) as string[]).filter(
      (file) => /\.ts$/.test(file) && !/\.test\.ts$/.test(file),
    );
    expect(files.length).toBeGreaterThan(50);
    const grants = files.filter((file) =>
      /\bGRANT\b[^;`]*\bON\b[^;`]*_socket_metadata/i.test(
        readFileSync(path.join(__dirname, file), "utf8"),
      ),
    );
    expect(grants).toEqual([]);
  });
});

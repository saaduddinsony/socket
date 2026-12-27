import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertReadOnlyAccess,
  forgetReadOnlyAccessForTests,
  prepareReadOnlyAccess,
} from "./read-only-access";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("./query", () => ({ executeQuery }));

/** A database that shows the setting until it is reset, with SQL of its own that uses it */
function database({ visible, usedBy = [] as string[], stays = false }) {
  const state = { visible };
  executeQuery.mockImplementation(async ({ query, readOnly }) => {
    if (/AS visible/.test(query)) {
      expect(readOnly).toBe(true);
      return { data: [{ visible: state.visible }] };
    }
    if (/AS has/.test(query)) return { data: [{ has: false }] }
    if (/AS cron/.test(query)) return { data: [{ cron: false }] };
    if (/SELECT DISTINCT name/.test(query))
      return { data: usedBy.map((name) => ({ name })) };
    if (/ALTER DATABASE/.test(query)) {
      state.visible = stays;
      return { data: [] };
    }
    throw new Error(`Unexpected: ${query}`);
  });
  return state;
}

const resets = () =>
  executeQuery.mock.calls.filter(([{ query }]) => /ALTER DATABASE/.test(query))
    .length;

describe("read-only SQL", () => {
  beforeEach(() => {
    executeQuery.mockReset();
    forgetReadOnlyAccessForTests();
  });

  it("takes the setting out once and lets the SQL run", async () => {
    database({ visible: true });
    await expect(assertReadOnlyAccess()).resolves.toBeUndefined();
    expect(resets()).toBe(1);
    const calls = executeQuery.mock.calls.length;
    await assertReadOnlyAccess();
    expect(executeQuery.mock.calls.length).toBe(calls);
  });

  it("looks again after a while, since a restore can bring the setting back", async () => {
    const state = database({ visible: false });
    expect(await prepareReadOnlyAccess(1_000_000)).toBeNull();
    state.visible = true;
    expect(await prepareReadOnlyAccess(1_040_000)).toBeNull();
    expect(resets()).toBe(1);
  });

  it("leaves the setting where the project's own SQL needs it, and says what that is", async () => {
    database({ visible: true, usedBy: ["function public.sign_token"] });
    await expect(assertReadOnlyAccess()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("function public.sign_token"),
    });
    expect(resets()).toBe(0);
  });

  it("refuses while the setting is still seen after it was taken out", async () => {
    database({ visible: true, stays: true });
    await expect(assertReadOnlyAccess()).rejects.toThrow(
      "Try again in a minute",
    );
  });

  it("refuses when the database cannot answer", async () => {
    executeQuery.mockResolvedValue({ error: new Error("no connection") });
    await expect(assertReadOnlyAccess()).rejects.toThrow("no connection");
  });
});

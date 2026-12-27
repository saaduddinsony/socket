import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkPostgresMove,
  getPostgresVersion,
  removePostgresCopy,
  startPostgresMove,
  undoPostgresMove,
} from "./postgres-version";

const mocks = vi.hoisted(() => ({
  files: {} as Record<string, unknown>,
  own: "default",
  helper: { major: 15 as number | null, running: true },
  job: { job: null as unknown, running: false },
  startJob: vi.fn(),
  waitForWorker: vi.fn(),
  assertAvailable: vi.fn(),
  projects: [] as { ref: string; name: string; inserted_at: string }[],
  copies: [] as { ref: string }[],
  serverId: null as string | null,
}));

vi.mock("./backups", () => ({
  assertAvailable: mocks.assertAvailable,
  currentRef: () => mocks.own,
  getBackupDir: () => "/backups",
  getBackupStatus: async () => ({}),
  readJob: async () => mocks.job,
  readJson: async (file: string) =>
    mocks.files[file.replace("/backups/", "")] ?? null,
  startJob: mocks.startJob,
  waitForWorker: mocks.waitForWorker,
}));
vi.mock("./metadata", () => ({
  getSocketProjects: async () => mocks.projects,
}));
vi.mock("./copies", () => ({ allCopies: async () => mocks.copies }));
vi.mock("./project-stack", () => ({
  currentStack: () => ({ serverId: mocks.serverId }),
  provisionerConfigured: () => true,
  callProvisioner: async () => mocks.helper,
}));

const moved = {
  state: "moved",
  from: { major: 15, data: "old" },
  to: { major: 17, data: "new" },
  movedAt: "2026-12-27T06:00:00.000Z",
};

beforeEach(() => {
  mocks.files = {};
  mocks.own = "default";
  mocks.helper = { major: 15, running: true };
  mocks.job = { job: null, running: false };
  mocks.projects = [];
  mocks.copies = [];
  mocks.serverId = null;
  mocks.startJob.mockReset().mockResolvedValue(undefined);
  mocks.waitForWorker.mockReset().mockResolvedValue({ exitCode: 0 });
  mocks.assertAvailable.mockReset();
});

describe("what the dashboard knows about the Postgres of a project", () => {
  it("leaves out jobs that are something else", async () => {
    mocks.job = { job: { type: "backup" }, running: true };
    expect(await getPostgresVersion("default")).toMatchObject({
      major: 15,
      busy: true,
      job: null,
    });
    mocks.job = { job: { type: "postgres-undo" }, running: false };
    expect((await getPostgresVersion("default")).job).toMatchObject({
      type: "postgres-undo",
    });
  });

  it("does not offer a move of its own to a project in the default project's database", async () => {
    mocks.files["postgres.json"] = moved;
    expect(await getPostgresVersion("sharedproject")).toMatchObject({
      shared: true,
      move: null,
      check: null,
    });
  });

  it("says that a paused project has to run", async () => {
    mocks.helper.running = false;
    expect((await getPostgresVersion("default")).unavailable).toContain(
      "paused",
    );
  });

  it("names the projects the old database of the first one does not know", async () => {
    mocks.files["postgres.json"] = moved;
    mocks.projects = [
      { ref: "default", name: "First", inserted_at: "2026-12-27T07:00:00Z" },
      { ref: "a", name: "Before", inserted_at: "2026-12-26T07:00:00Z" },
      { ref: "b", name: "After", inserted_at: "2026-12-27T07:00:00Z" },
    ];
    const { move } = await getPostgresVersion("default");
    expect(move).toMatchObject({
      from: 15,
      to: 17,
      canUndo: true,
      projectsSince: ["After"],
    });
    mocks.files["postgres.json"] = {
      ...moved,
      oldRemovedAt: "2026-12-27T08:00:00Z",
    };
    expect((await getPostgresVersion("default")).move).toMatchObject({
      canUndo: false,
      canRemoveCopy: false,
      projectsSince: [],
    });
  });
});

describe("what cannot move yet", () => {
  it("says to delete read copies first, and starts nothing", async () => {
    mocks.copies = [{ ref: "default" }, { ref: "other" }];
    mocks.files["postgres-check.json"] = {
      at: "1",
      ok: true,
      problems: [],
      notes: [],
    };
    const { check } = await getPostgresVersion("default");
    expect(check?.ok).toBe(false);
    expect(check?.problems[0]).toContain("has a read copy");
    await expect(startPostgresMove()).rejects.toThrow("read copy");
    await expect(undoPostgresMove()).rejects.toThrow("read copy");
    expect(mocks.startJob).not.toHaveBeenCalled();
  });

  it("leaves the database of a project on a joined server alone", async () => {
    mocks.serverId = "srv_0123456789ab";
    expect((await getPostgresVersion("default")).unavailable).toContain(
      "joined server",
    );
    await expect(startPostgresMove()).rejects.toThrow("joined server");
    expect(mocks.startJob).not.toHaveBeenCalled();
  });
});

describe("pressing the buttons", () => {
  it("answers with what the check wrote down, also when the worker ended at once", async () => {
    const found = { at: "2", ok: false, problems: ["no"], notes: [] };
    mocks.startJob.mockImplementation(async () => {
      mocks.files["postgres-check.json"] = found;
      throw new Error("The worker ended");
    });
    expect(await checkPostgresMove()).toEqual(found);
  });

  it("never passes an old check on as a new one", async () => {
    mocks.files["postgres-check.json"] = {
      at: "1",
      ok: true,
      problems: [],
      notes: [],
    };
    await expect(checkPostgresMove()).rejects.toThrow("did not finish");
    mocks.startJob.mockRejectedValue(new Error("no helper"));
    await expect(checkPostgresMove()).rejects.toThrow("no helper");
  });

  it("starts nothing while something else is under way", async () => {
    mocks.assertAvailable.mockImplementation(() => {
      throw new Error("busy");
    });
    for (const press of [
      checkPostgresMove,
      startPostgresMove,
      undoPostgresMove,
      removePostgresCopy,
    ]) {
      await expect(press()).rejects.toThrow("busy");
    }
    expect(mocks.startJob).not.toHaveBeenCalled();
  });

  it("reports why a copy could not be removed", async () => {
    mocks.waitForWorker.mockResolvedValue({ exitCode: 1, error: "in use" });
    await expect(removePostgresCopy()).rejects.toThrow("in use");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FAILED_ATTEMPTS, resetLoginGuard } from "./login-guard";
import { resolveMcpAccess } from "./mcp-access";

const mocks = vi.hoisted(() => ({
  verifyConnectionToken: vi.fn(),
  verifyAccessToken: vi.fn(),
  getSocketProjectByRef: vi.fn(),
}));

vi.mock("./access-tokens", async (original) => ({
  ...(await original<typeof import("./access-tokens")>()),
  verifyAccessToken: mocks.verifyAccessToken,
}));
vi.mock("./oauth/server", () => ({
  verifyConnectionToken: mocks.verifyConnectionToken,
}));
vi.mock("./metadata", () => ({
  getSocketProjectByRef: mocks.getSocketProjectByRef,
  resolveProjectRef: vi.fn(async (id: string) =>
    id === "shop-eu" ? SHOP_REF : id,
  ),
  getProjectStack: vi.fn(async (ref: string) => ({
    ref,
    serviceKey: `service-of-${ref}`,
  })),
  ProjectRemovedError: class ProjectRemovedError extends Error {},
}));

const SHOP_REF = vi.hoisted(() => "ripfktagiynlyjvlcmlq");
const SHOP = SHOP_REF;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const token = bearer(`sbp_${"a".repeat(40)}`);
const grant = (permissions: string[], projectRefs: string[] | null = null) => ({
  id: 1,
  name: "t",
  projectRefs,
  permissions,
});
const READ = ["projects_read", "database_read"];

describe("who may use the MCP server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetLoginGuard();
    mocks.verifyAccessToken.mockResolvedValue(null);
    mocks.verifyConnectionToken.mockResolvedValue(null);
    mocks.getSocketProjectByRef.mockImplementation(async (ref: string) =>
      ref === "default"
        ? { ref, status: "ACTIVE_HEALTHY" }
        : ref === SHOP
          ? {
              ref,
              status: "ACTIVE_HEALTHY",
              stack_kind: "stack",
              db_password: "p",
              jwt_secret: "s",
              anon_key: "a",
              service_role_key: "k",
            }
          : null,
    );
  });

  it("refuses a caller without a key before looking anything up", async () => {
    expect(await resolveMcpAccess({ headers: {} })).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(mocks.getSocketProjectByRef).not.toHaveBeenCalled();
  });

  it("refuses a wrong key the same way for a project that exists and one that does not", async () => {
    const real = await resolveMcpAccess({
      headers: bearer("wrong"),
      projectRef: SHOP,
    });
    const none = await resolveMcpAccess({
      headers: bearer("wrong"),
      projectRef: "nope",
    });
    expect(real).toMatchObject({ ok: false, status: 401 });
    expect(none).toEqual(real);
  });

  it("is read only unless the caller asks to write", async () => {
    mocks.verifyAccessToken.mockResolvedValue(
      grant([...READ, "database_write"]),
    );
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({
      ok: true,
      ref: "default",
      readOnly: true,
    });
    expect(
      await resolveMcpAccess({ headers: token, readOnly: true }),
    ).toMatchObject({
      readOnly: true,
    });
    expect(
      await resolveMcpAccess({ headers: token, readOnly: false }),
    ).toMatchObject({
      ok: true,
      readOnly: false,
    });
  });

  it("never lets a read-only token write", async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ));
    expect(
      await resolveMcpAccess({ headers: token, readOnly: false }),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({
      ok: true,
      readOnly: true,
    });
  });

  it("keeps a token inside its projects", async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ, [SHOP]));
    expect(
      await resolveMcpAccess({ headers: token, projectRef: SHOP }),
    ).toMatchObject({
      ok: true,
      ref: SHOP,
      stack: { ref: SHOP },
    });
    // The first project is not in the token: as if it did not exist
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(
      await resolveMcpAccess({ headers: token, projectRef: "nope" }),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it("refuses a token that may not read the database", async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(["projects_read"]));
    expect(await resolveMcpAccess({ headers: token })).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("takes the service key of the project in the address, and no other project", async () => {
    const own = await resolveMcpAccess({
      headers: bearer(`service-of-${SHOP}`),
      projectRef: SHOP,
      readOnly: false,
    });
    expect(own).toMatchObject({ ok: true, ref: SHOP, readOnly: false });
    expect(
      await resolveMcpAccess({ headers: { apikey: "service-of-default" } }),
    ).toMatchObject({
      ok: true,
      readOnly: true,
    });
    expect(
      await resolveMcpAccess({
        headers: bearer("service-of-default"),
        projectRef: SHOP,
      }),
    ).toMatchObject({ ok: false, status: 401 });
  });

  it("takes the dashboard login", async () => {
    vi.stubEnv("DASHBOARD_USERNAME", "admin");
    vi.stubEnv("DASHBOARD_PASSWORD", "secret");
    const basic = {
      authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
    };
    expect(
      await resolveMcpAccess({ headers: basic, readOnly: false }),
    ).toMatchObject({
      ok: true,
      readOnly: false,
    });
    const wrong = {
      authorization: `Basic ${Buffer.from("admin:nope").toString("base64")}`,
    };
    expect(await resolveMcpAccess({ headers: wrong })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("finds a project by the ID people see", async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ, [SHOP]));
    expect(
      await resolveMcpAccess({ headers: token, projectRef: "shop-eu" }),
    ).toMatchObject({
      ok: true,
      ref: SHOP,
    });
  });

  it("counts wrong dashboard logins and then stops checking them", async () => {
    vi.stubEnv("DASHBOARD_USERNAME", "admin");
    vi.stubEnv("DASHBOARD_PASSWORD", "secret");
    const from = {
      "x-forwarded-for": "203.0.113.9",
      apikey: "service-of-default",
    };
    const wrong = {
      ...from,
      authorization: `Basic ${Buffer.from("admin:nope").toString("base64")}`,
    };
    for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt++) {
      // The service key beside a wrong login does not get the request in
      expect(await resolveMcpAccess({ headers: wrong })).toMatchObject({
        ok: false,
        status: 401,
      });
    }
    const right = {
      ...from,
      authorization: `Basic ${Buffer.from("admin:secret").toString("base64")}`,
    };
    expect(await resolveMcpAccess({ headers: right })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("does not work on a paused project or one without a database of its own", async () => {
    mocks.verifyAccessToken.mockResolvedValue(grant(READ));
    mocks.getSocketProjectByRef.mockResolvedValue({
      ref: "legacy",
      status: "ACTIVE_HEALTHY",
    });
    expect(
      await resolveMcpAccess({ headers: token, projectRef: "legacy" }),
    ).toMatchObject({
      ok: false,
      status: 404,
    });
    mocks.getSocketProjectByRef.mockResolvedValue({
      ref: SHOP,
      status: "INACTIVE",
      stack_kind: "stack",
      db_password: "p",
      jwt_secret: "s",
      anon_key: "a",
      service_role_key: "k",
    });
    expect(
      await resolveMcpAccess({ headers: token, projectRef: SHOP }),
    ).toMatchObject({
      ok: false,
      status: 503,
    });
  });

  describe("an app that signed in with Socket", () => {
    const signedIn = bearer(`sbp_oauth_${"b".repeat(40)}`);
    const connection = (projectRef: string, mayWrite = false) => ({
      connectionId: 7,
      projectRef,
      mayWrite,
      clientName: "Claude",
    });

    it("reaches the project it signed in for, reading only", async () => {
      mocks.verifyConnectionToken.mockResolvedValue(connection(SHOP));
      expect(
        await resolveMcpAccess({ headers: signedIn, projectRef: SHOP }),
      ).toMatchObject({
        ok: true,
        ref: SHOP,
        readOnly: true,
      });
      // Its token is never looked up as an access token or compared with the service key
      expect(mocks.verifyAccessToken).not.toHaveBeenCalled();
    });

    it("reaches it under the ID people see as well", async () => {
      mocks.verifyConnectionToken.mockResolvedValue(connection(SHOP_REF));
      expect(
        await resolveMcpAccess({ headers: signedIn, projectRef: "shop-eu" }),
      ).toMatchObject({
        ok: true,
        ref: SHOP_REF,
      });
    });

    it("is turned away from every other project as if it had no key", async () => {
      mocks.verifyConnectionToken.mockResolvedValue(connection(SHOP));
      const other = await resolveMcpAccess({ headers: signedIn });
      expect(other).toMatchObject({ ok: false, status: 401 });
      expect(other).toEqual(await resolveMcpAccess({ headers: {} }));
      expect(mocks.getSocketProjectByRef).not.toHaveBeenCalled();
    });

    it("writes only when the address asks and the approval allows it", async () => {
      mocks.verifyConnectionToken.mockResolvedValue(
        connection("default", false),
      );
      expect(
        await resolveMcpAccess({ headers: signedIn, readOnly: false }),
      ).toMatchObject({
        ok: true,
        readOnly: true,
      });
      mocks.verifyConnectionToken.mockResolvedValue(
        connection("default", true),
      );
      expect(await resolveMcpAccess({ headers: signedIn })).toMatchObject({
        readOnly: true,
      });
      expect(
        await resolveMcpAccess({ headers: signedIn, readOnly: false }),
      ).toMatchObject({
        ok: true,
        readOnly: false,
      });
    });

    it("is refused once its connection has ended", async () => {
      expect(await resolveMcpAccess({ headers: signedIn })).toMatchObject({
        ok: false,
        status: 401,
      });
    });
  });

  it("does not take the token of an app user for a key", async () => {
    // What Auth hands a person who signed in to an app built on the project: a JWT
    const part = (value: object) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const userJwt = `${part({ alg: "HS256" })}.${part({ role: "authenticated" })}.signature`;
    expect(await resolveMcpAccess({ headers: bearer(userJwt) })).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(mocks.verifyConnectionToken).not.toHaveBeenCalled();
  });
});

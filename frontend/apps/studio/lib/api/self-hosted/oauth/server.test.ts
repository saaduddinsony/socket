import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { approverOf } from "./approver";
import { clearClientCache } from "./clients";
import {
  approveAuthorizeRequest,
  AuthorizeError,
  denialUrl,
  exchangeToken,
  readAuthorizeRequest,
  TokenError,
  verifyConnectionToken,
} from "./server";

// The tables, kept in memory. The real statements are exercised against a real database
// in the conformance suite; here the rules around them are.
const db = vi.hoisted(() => ({
  connections: new Map<number, any>(),
  codes: new Map<string, any>(),
  tokens: new Map<string, any>(),
  clients: new Map<string, any>(),
  nextId: 1,
  now: 0,
}));

vi.mock("./store", async (original) => {
  const real = await original<typeof import("./store")>();
  const revokeConnection = async (id: number | string) => {
    const connection = db.connections.get(Number(id));
    if (!connection || connection.revoked_at) return false;
    connection.revoked_at = "now";
    for (const [hash, token] of db.tokens)
      if (token.connection_id === Number(id)) db.tokens.delete(hash);
    return true;
  };
  return {
    ...real,
    revokeConnection,
    findRegisteredClient: async (id: string) => db.clients.get(id) ?? null,
    createConnectionWithCode: async (input: any) => {
      const id = db.nextId++;
      db.connections.set(id, {
        id,
        client_id: input.client.id,
        client_name: input.client.name,
        redirect_uri: input.redirectUri,
        project_ref: input.projectRef,
        scopes: input.scopes,
        approver_stamp: input.approver.stamp,
        revoked_at: null,
      });
      const code = real.newCode();
      db.codes.set(code, {
        connection_id: id,
        code_challenge: input.codeChallenge,
        expires_at: db.now + real.CODE_SECONDS * 1000,
        used: false,
      });
      return code;
    },
    redeemCode: async (code: string) => {
      const row = db.codes.get(code);
      if (!row) return null;
      const connection = db.connections.get(row.connection_id);
      if (row.used) {
        await revokeConnection(row.connection_id);
        return null;
      }
      if (row.expires_at <= db.now || connection.revoked_at) return null;
      row.used = true;
      return { connection, codeChallenge: row.code_challenge };
    },
    issueTokens: async (id: number) => {
      const accessToken = `sbp_oauth_${crypto.randomBytes(20).toString("hex")}`;
      const refreshToken = `sbr_${crypto.randomBytes(32).toString("hex")}`;
      db.tokens.set(accessToken, {
        connection_id: id,
        kind: "access",
        expires_at: db.now + 3600_000,
      });
      db.tokens.set(refreshToken, {
        connection_id: id,
        kind: "refresh",
        expires_at: db.now + 30 * 86400_000,
      });
      return { accessToken, refreshToken, expiresIn: 3600 };
    },
    redeemRefreshToken: async (token: string) => {
      const row = db.tokens.get(token);
      if (!row || row.kind !== "refresh") return null;
      if (row.used_at !== undefined) {
        if (db.now - row.used_at > real.REFRESH_RETRY_SECONDS * 1000) {
          await revokeConnection(row.connection_id);
        }
        return null;
      }
      if (row.expires_at <= db.now) return null;
      row.used_at = db.now;
      return db.connections.get(row.connection_id);
    },
    findConnectionByAccessToken: async (token: string) => {
      const row = db.tokens.get(token);
      if (!row || row.kind !== "access" || row.expires_at <= db.now)
        return null;
      const connection = db.connections.get(row.connection_id);
      return connection.revoked_at ? null : connection;
    },
  };
});

vi.mock("../metadata", () => ({
  getSocketProjectByRef: vi.fn(async (ref: string) =>
    ref === "default"
      ? { ref, name: "First project" }
      : ref === "shop"
        ? {
            ref,
            name: "Shop",
            stack_kind: "stack",
            db_password: "p",
            jwt_secret: "s",
            anon_key: "a",
            service_role_key: "k",
          }
        : null,
  ),
  ProjectRemovedError: class ProjectRemovedError extends Error {},
  // 'shop-eu' is the ID people see for 'shop', 'old-shop' one it had before
  resolveProjectRef: vi.fn(async (id: string) =>
    ["shop-eu", "old-shop"].includes(id) ? "shop" : id,
  ),
}));

vi.mock("./safe-fetch", async (original) => ({
  ...(await original<typeof import("./safe-fetch")>()),
  fetchPublicJson: vi.fn(async (url: string) => {
    if (url === "https://app.example/client.json") {
      return {
        client_id: url,
        client_name: "Example App",
        redirect_uris: ["https://app.example/cb"],
      };
    }
    throw new (
      await original<typeof import("./safe-fetch")>()
    ).FetchFailedError("It could not be reached");
  }),
}));

const ORIGIN = "https://socket.example.com";
const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
  };
};

const ask = (challenge: string, extra: Record<string, string> = {}) => ({
  response_type: "code",
  client_id: CLAUDE,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "abc",
  resource: `${ORIGIN}/mcp`,
  ...extra,
});

/** A whole sign-in up to the code, as the consent page drives it. */
async function signIn(extra: Record<string, string> = {}, write = false) {
  const { verifier, challenge } = pkce();
  const request = await readAuthorizeRequest(ask(challenge, extra), ORIGIN);
  const back = new URL(
    await approveAuthorizeRequest(request, ORIGIN, approverOf()!, { write }),
  );
  return { verifier, code: back.searchParams.get("code")!, back, request };
}

const trade = (
  code: string,
  verifier: string,
  extra: Record<string, string> = {},
) =>
  exchangeToken(
    {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: CLAUDE,
      redirect_uri: CALLBACK,
      ...extra,
    },
    ORIGIN,
  );

beforeEach(() => {
  db.connections.clear();
  db.codes.clear();
  db.tokens.clear();
  db.clients.clear();
  db.nextId = 1;
  db.now = 1_000_000;
  clearClientCache();
  vi.unstubAllEnvs();
  vi.stubEnv("DASHBOARD_USERNAME", "admin");
  vi.stubEnv("DASHBOARD_PASSWORD", "correct horse");
  vi.stubEnv("AUTH_JWT_SECRET", "secret");
});

describe("starting a sign-in", () => {
  it("reads who asks, for which project, and what for", async () => {
    const request = await readAuthorizeRequest(ask(pkce().challenge), ORIGIN);
    expect(request).toMatchObject({
      client: { name: "Claude", kind: "known" },
      projectRef: "default",
      projectName: "First project",
      scopes: ["database:read"],
    });
  });

  it.each([
    ["an unknown app", { client_id: "https://nobody.example/app.json" }],
    ["an app ID that is not one", { client_id: "claude" }],
    [
      "a return address the app did not declare",
      { redirect_uri: "https://evil.example/cb" },
    ],
    [
      "a return address that only starts the same",
      { redirect_uri: `${CALLBACK}.evil.example` },
    ],
    ["no PKCE challenge", { code_challenge: "" }],
    ["the weak PKCE method", { code_challenge_method: "plain" }],
    ["another kind of sign-in", { response_type: "token" }],
    [
      "a project that does not exist",
      { resource: `${ORIGIN}/projects/nope/mcp` },
    ],
    [
      "an MCP address of another server",
      { resource: "https://other.example.com/mcp" },
    ],
  ])("refuses %s, and never redirects", async (_name, change) => {
    await expect(
      readAuthorizeRequest(ask(pkce().challenge, change), ORIGIN),
    ).rejects.toThrow(AuthorizeError);
    expect(db.connections.size).toBe(0);
  });

  it("tells the app only that the person said no", async () => {
    const request = await readAuthorizeRequest(ask(pkce().challenge), ORIGIN);
    const url = new URL(denialUrl(request, ORIGIN));
    expect(`${url.origin}${url.pathname}`).toBe(CALLBACK);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      error: "access_denied",
      state: "abc",
      iss: ORIGIN,
    });
  });
});

describe("approving", () => {
  it("sends the person back to the declared address with a code, the state and this server", async () => {
    const { back } = await signIn();
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("abc");
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("gives reading only, unless the app asked to write and the person ticked it", async () => {
    const plain = await signIn({}, true); // ticked, but the app never asked
    expect((await trade(plain.code, plain.verifier)).scope).toBe(
      "database:read",
    );

    const asked = await signIn(
      { scope: "database:read database:write" },
      false,
    ); // asked, not ticked
    expect((await trade(asked.code, asked.verifier)).scope).toBe(
      "database:read",
    );

    const both = await signIn({ scope: "database:read database:write" }, true);
    expect((await trade(both.code, both.verifier)).scope).toBe(
      "database:read database:write",
    );
  });
});

describe("trading the code for tokens", () => {
  it("works once, with the verifier that belongs to the challenge", async () => {
    const { code, verifier } = await signIn();
    const tokens = await trade(code, verifier);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens.access_token).toMatch(/^sbp_oauth_[a-f0-9]{40}$/);
    expect(await verifyConnectionToken(tokens.access_token)).toMatchObject({
      projectRef: "default",
      mayWrite: false,
      clientName: "Claude",
    });
  });

  it("a code used twice ends the connection it made", async () => {
    const { code, verifier } = await signIn();
    const tokens = await trade(code, verifier);
    await expect(trade(code, verifier)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect(await verifyConnectionToken(tokens.access_token)).toBeNull();
  });

  it.each([
    ["a wrong verifier", () => ({ code_verifier: pkce().verifier })],
    ["another app", () => ({ client_id: "https://app.example/client.json" })],
    [
      "another return address",
      () => ({ redirect_uri: "https://app.example/cb" }),
    ],
    ["another project", () => ({ resource: `${ORIGIN}/projects/shop/mcp` })],
  ])("refuses %s, and the code is spent", async (_name, change) => {
    const { code, verifier } = await signIn();
    await expect(trade(code, verifier, change())).rejects.toBeInstanceOf(
      TokenError,
    );
    await expect(trade(code, verifier)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect([...db.tokens.values()]).toHaveLength(0);
  });

  it("refuses a code after a minute", async () => {
    const { code, verifier } = await signIn();
    db.now += 61_000;
    await expect(trade(code, verifier)).rejects.toMatchObject({
      code: "invalid_grant",
    });
  });

  it("refuses a made-up code and other grant types", async () => {
    await expect(trade("x".repeat(43), pkce().verifier)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    await expect(
      exchangeToken({ grant_type: "client_credentials" }, ORIGIN),
    ).rejects.toMatchObject({
      code: "unsupported_grant_type",
    });
    await expect(
      exchangeToken({ grant_type: "password", username: "admin" }, ORIGIN),
    ).rejects.toMatchObject({
      code: "unsupported_grant_type",
    });
  });
});

describe("staying connected", () => {
  const refresh = (token: string, extra: Record<string, string> = {}) =>
    exchangeToken(
      {
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: CLAUDE,
        ...extra,
      },
      ORIGIN,
    );

  it("replaces the refresh token each time it is used", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    const second = await refresh(first.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await verifyConnectionToken(second.access_token)).not.toBeNull();
  });

  it("treats a quick second use as a retry, and a late one as theft", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    const second = await refresh(first.refresh_token);

    db.now += 5_000;
    await expect(refresh(first.refresh_token)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect(await verifyConnectionToken(second.access_token)).not.toBeNull();

    db.now += 120_000;
    await expect(refresh(first.refresh_token)).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect(await verifyConnectionToken(second.access_token)).toBeNull();
    await expect(refresh(second.refresh_token)).rejects.toMatchObject({
      code: "invalid_grant",
    });
  });

  it("refuses a refresh token from another app, and ends the connection", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    await expect(
      refresh(first.refresh_token, {
        client_id: "https://app.example/client.json",
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await verifyConnectionToken(first.access_token)).toBeNull();
  });

  it("belongs to the project, whichever of its IDs the address carries", async () => {
    const address = (id: string) => `${ORIGIN}/projects/${id}/mcp`;
    const { code, verifier, request } = await signIn({
      resource: address("shop-eu"),
    });
    expect(request).toMatchObject({
      projectRef: "shop",
      resource: address("shop-eu"),
    });
    const first = await trade(code, verifier, { resource: address("shop-eu") });
    expect(await verifyConnectionToken(first.access_token)).toMatchObject({
      projectRef: "shop",
    });
    // The ID changed since, and the app still sends the one it was given
    const second = await refresh(first.refresh_token, {
      resource: address("old-shop"),
    });
    await expect(
      refresh(second.refresh_token, { resource: `${ORIGIN}/mcp` }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("does not take an access token as a refresh token", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    await expect(refresh(first.access_token)).rejects.toMatchObject({
      code: "invalid_grant",
    });
  });

  it("ends every connection when the dashboard password changes", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    vi.stubEnv("DASHBOARD_PASSWORD", "a new password");
    expect(await verifyConnectionToken(first.access_token)).toBeNull();
    await expect(refresh(first.refresh_token)).rejects.toMatchObject({
      code: "invalid_grant",
    });
  });

  it("stops an access token after an hour", async () => {
    const { code, verifier } = await signIn();
    const first = await trade(code, verifier);
    db.now += 3601_000;
    expect(await verifyConnectionToken(first.access_token)).toBeNull();
  });
});

describe("a server without a dashboard login", () => {
  it("has nobody who could approve", () => {
    vi.stubEnv("DASHBOARD_PASSWORD", "");
    expect(approverOf()).toBeNull();
  });
});

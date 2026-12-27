import { createMocks } from "node-mocks-http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSupabaseMcpServer } from "@supabase/mcp-server-supabase";

import handler from "../../../../pages/api/mcp/index";
import { mswServer } from "@/tests/lib/msw";

// Mock the MCP SDK and Supabase MCP server to avoid Hono/node-mocks-http compatibility issues.
//
// Starting with MCP SDK v1.25.x (required by @supabase/mcp-server-supabase@0.6.2), the SDK
// uses @hono/node-server for converting between Node.js HTTP and Web Standard APIs. This is
// incompatible with the node-mocks-http library used in these tests.
//
// Since these tests focus on query parameter validation in the API handler rather than
// testing the MCP transport implementation, we mock both packages to avoid hitting the
// incompatible Hono code paths.
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: vi.fn().mockImplementation(() => ({
    handleRequest: vi.fn().mockResolvedValue(undefined),
  })),
}));

const { resolveMcpAccess, createSupabaseMcpServer } = vi.hoisted(() => ({
  resolveMcpAccess: vi.fn(),
  createSupabaseMcpServer: vi.fn(),
}));

// Who may call is tested in lib/api/self-hosted/mcp-access.test.ts
vi.mock("@/lib/api/self-hosted/mcp-access", () => ({ resolveMcpAccess }));

const docsReachable = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/self-hosted/mcp-docs", () => ({ docsReachable }));
vi.mock("@supabase/mcp-server-supabase", () => ({ createSupabaseMcpServer }));

const stack = {
  ref: "default",
  kind: "default",
  serviceKey: "test-service-key",
};
const headers = { authorization: "Bearer test-service-key" };

describe("/api/mcp", () => {
  beforeEach(() => {
    // Disable MSW for these tests
    mswServer.close();
    // Clear mock state between tests
    vi.clearAllMocks();
    createSupabaseMcpServer.mockReturnValue({
      connect: vi.fn().mockResolvedValue(undefined),
    });
    resolveMcpAccess.mockResolvedValue({
      ok: true,
      ref: "default",
      stack,
      readOnly: true,
    });
    docsReachable.mockResolvedValue(true);
  });

  describe("Authentication", async () => {
    const send = async (query: Record<string, string> = {}) => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query,
        body: {},
      });
      await handler(req, res);
      return res;
    };

    it("should answer what the access check says to a refused caller", async () => {
      resolveMcpAccess.mockResolvedValue({
        ok: false,
        status: 401,
        message: "Send a key",
      });
      const res = await send();
      expect(res._getStatusCode()).toBe(401);
      expect(res.getHeader("www-authenticate")).toMatch(/^Bearer/);
      expect(createSupabaseMcpServer).not.toHaveBeenCalled();

      resolveMcpAccess.mockResolvedValue({
        ok: false,
        status: 404,
        message: "Project not found",
      });
      expect((await send({ project_ref: "other" }))._getStatusCode()).toBe(404);
      expect(createSupabaseMcpServer).not.toHaveBeenCalled();
    });

    it("should be read only unless the address says otherwise", async () => {
      await send();
      expect(resolveMcpAccess).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectRef: undefined, readOnly: undefined }),
      );
      expect(createSupabaseMcpServer).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: "default", readOnly: true }),
      );

      resolveMcpAccess.mockResolvedValue({
        ok: true,
        ref: "shop",
        stack,
        readOnly: false,
      });
      await send({ read_only: "false", project_ref: "shop" });
      expect(resolveMcpAccess).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectRef: "shop", readOnly: false }),
      );
      expect(createSupabaseMcpServer).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: "shop", readOnly: false }),
      );
    });

    it("should refuse a project ID that is not one", async () => {
      expect((await send({ project_ref: "../etc" }))._getStatusCode()).toBe(
        400,
      );
      expect(resolveMcpAccess).not.toHaveBeenCalled();
    });
  });

  describe("Method handling", async () => {
    it("should handle POST requests", async () => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: {},
        body: {},
      });

      await handler(req, res);

      expect(res._getStatusCode()).not.toBe(405);
    });

    // The transport closes the connection shortly after its answer, so the gateway must
    // not reuse it: a call on a closing connection fails with a 502
    it("tells the gateway not to reuse the connection of an MCP answer", async () => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: {},
        body: {},
      });

      await handler(req, res);

      expect(res._getHeaders().connection).toBe("close");
    });

    it("introduces itself as Socket", async () => {
      const server = {
        connect: vi.fn().mockResolvedValue(undefined),
        _serverInfo: { name: "supabase", title: "Supabase", version: "1" },
      };
      vi.mocked(createSupabaseMcpServer).mockReturnValueOnce(server as never);
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: {},
        body: {},
      });

      await handler(req, res);

      expect(server._serverInfo).toEqual({
        name: "socket",
        title: "Socket",
        version: "1",
      });
    });

    it("should return 405 for non-POST methods", async () => {
      const { req, res } = createMocks({
        method: "GET",
        headers,
      });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(405);
      expect(JSON.parse(res._getData())).toEqual({
        error: { message: "Method GET Not Allowed" },
      });
      expect(res._getHeaders()).toEqual({
        allow: ["POST"],
        "content-type": "application/json",
      });
    });
  });

  describe("Query validation", async () => {
    it("should accept valid feature groups", async () => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: { features: "docs,database" },
        body: {},
      });

      await handler(req, res);

      expect(res._getStatusCode()).not.toBe(400);
    });

    it("should reject invalid feature groups", async () => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: { features: "invalid,unknown" },
        body: {},
      });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty("error");
    });

    it("should work without features parameter", async () => {
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: {},
        body: {},
      });

      await handler(req, res);

      expect(res._getStatusCode()).not.toBe(400);
      expect(createSupabaseMcpServer.mock.calls[0][0].features).toBeUndefined();
    });

    it("leaves the docs tool out on a server that cannot reach the documentation site", async () => {
      docsReachable.mockResolvedValue(false);
      const { req, res } = createMocks({
        method: "POST",
        headers,
        query: {},
        body: {},
      });

      await handler(req, res);

      expect(createSupabaseMcpServer.mock.calls[0][0].features).toEqual([
        "database",
        "development",
        "debugging",
      ]);
    });
  });
});

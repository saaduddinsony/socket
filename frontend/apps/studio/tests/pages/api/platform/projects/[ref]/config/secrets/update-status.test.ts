import { createMocks } from "node-mocks-http";
import { describe, expect, it, vi } from "vitest";

import handler from "@/pages/api/platform/projects/[ref]/config/secrets/update-status";

vi.mock("@/lib/api/apiWrapper", () => ({
  default: (
    req: unknown,
    res: unknown,
    fn: (req: unknown, res: unknown) => unknown,
  ) => fn(req, res),
}));

describe("GET /platform/projects/[ref]/config/secrets/update-status", () => {
  it("answers that no JWT secret change is in progress", async () => {
    const { req, res } = createMocks({
      method: "GET",
      query: { ref: "default" },
    });
    await handler(req as any, res as any);

    expect(res._getStatusCode()).toBe(200);
    // The API Keys page reads `update_status`; null means "nothing is being updated".
    expect(res._getJSONData()).toEqual({ update_status: null });
  });

  it("refuses other methods", async () => {
    const { req, res } = createMocks({
      method: "POST",
      query: { ref: "default" },
    });
    await handler(req as any, res as any);

    expect(res._getStatusCode()).toBe(405);
    expect(res.getHeader("Allow")).toEqual(["GET"]);
  });
});

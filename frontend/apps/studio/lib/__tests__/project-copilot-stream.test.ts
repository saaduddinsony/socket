import { beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectCopilotError, streamProjectCopilotChat } from "../ai-api";

const ask = (onEvent: (event: any) => void = () => {}) =>
  streamProjectCopilotChat(
    "token",
    "ref",
    "session-1",
    { message: "hi" },
    onEvent,
  );

const streamOf = (...parts: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts)
          controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }),
  );

describe("streamProjectCopilotChat", () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  it("passes on why a question was refused, so that the person gets it back", async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      Response.json(
        { code: "no_model", message: "No model has a key yet." },
        { status: 409 },
      ),
    );
    const error = await ask().catch((e) => e);
    expect(error).toBeInstanceOf(ProjectCopilotError);
    expect(error).toMatchObject({
      code: "no_model",
      message: "No model has a key yet.",
      asked: false,
    });
  });

  it("has words for a gateway that answers with a page", async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      new Response("<html>", { status: 502 }),
    );
    await expect(ask()).rejects.toMatchObject({ code: "failed", asked: false });
  });

  it("reports events also when they arrive in pieces", async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      streamOf(
        'data: {"event":"delta","te',
        'xt":"Hel"}\n\ndata: {"event":"delta","text":"lo"}\n',
        '\ndata: {"event":"complete","message_id":"m","content":"Hello","model":"x"}\n\n',
      ),
    );
    const events: any[] = [];
    await ask((event) => events.push(event));
    expect(events.map(({ event }) => event)).toEqual([
      "delta",
      "delta",
      "complete",
    ]);
  });

  it("does not take an answer that broke off for a whole one", async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(
      streamOf('data: {"event":"delta","text":"Hel"}\n\n'),
    );
    await expect(ask()).rejects.toMatchObject({ code: "cut_off", asked: true });
    vi.mocked(global.fetch).mockResolvedValueOnce(
      streamOf(
        'data: {"event":"error","code":"rate_limited","error":"Too many"}\n\n',
      ),
    );
    await expect(ask()).rejects.toMatchObject({
      code: "rate_limited",
      message: "Too many",
      asked: true,
    });
  });
});

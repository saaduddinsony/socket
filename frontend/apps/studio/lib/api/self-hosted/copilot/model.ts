// Asks the project's AI service for one step of the model. The provider key stays there.

import { currentStack, stackEnv } from "../project-stack";
import { CopilotError } from "./copilot-error";

export type ToolCall = { id: string; name: string; arguments: string };

export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type ModelInfo = { id: string; label: string; available: boolean };
export type Models = { models: ModelInfo[]; auto: string | null };

type StepEvent =
  | { event: "delta"; text: string }
  | { event: "tool_calls"; calls: ToolCall[] }
  | { event: "done"; model: string }
  | { event: "error"; code: string; error: string };

const NO_SERVICE = new CopilotError(
  503,
  "no_ai_service",
  "The AI service of this project is switched off or not answering.",
);
const OLD_SERVICE = new CopilotError(
  503,
  "old_ai_service",
  "The AI service of this project is older than this version of Socket. Update its services first.",
);

async function ask(path: string, init: RequestInit): Promise<Response> {
  const { kind, services } = currentStack();
  if (kind !== "default" && !services.ai) throw NO_SERVICE;
  const { SUPABASE_URL: url, SUPABASE_SERVICE_KEY: key } = stackEnv();
  let response: Response;
  try {
    response = await fetch(`${url}/api/copilot/assistant/${path}`, {
      ...init,
      headers: {
        apikey: key ?? "",
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
    });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw NO_SERVICE;
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
  };
  if (body.code && body.error)
    throw new CopilotError(409, body.code, body.error);
  throw response.status === 404 ? OLD_SERVICE : NO_SERVICE;
}

export async function getModels(): Promise<Models> {
  const response = await ask("models", { signal: AbortSignal.timeout(10_000) });
  return (await response.json()) as Models;
}

/** One call of the model. Text arrives through `onText` while it is written. */
export async function runStep(
  body: { model: string; messages: ModelMessage[]; tools: unknown[] },
  signal: AbortSignal,
  onText: (text: string) => Promise<void> | void,
): Promise<{ text: string; calls: ToolCall[]; model: string }> {
  const response = await ask("step", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
  const step = { text: "", calls: [] as ToolCall[], model: "" };
  let finished = false;
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    rest += decoder.decode(chunk, { stream: true });
    const parts = rest.split("\n\n");
    rest = parts.pop() ?? "";
    for (const part of parts) {
      if (!part.startsWith("data: ")) continue;
      const event = JSON.parse(part.slice(6)) as StepEvent;
      if (event.event === "delta") {
        step.text += event.text;
        await onText(event.text);
      } else if (event.event === "tool_calls") {
        step.calls = event.calls;
      } else if (event.event === "done") {
        step.model = event.model;
        finished = true;
      } else if (event.event === "error") {
        throw new CopilotError(502, event.code, event.error);
      }
    }
  }
  if (!finished)
    throw new CopilotError(
      502,
      "cut_off",
      "The answer was cut off. Ask again.",
    );
  return step;
}

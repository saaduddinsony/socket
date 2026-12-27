import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "common";
import {
  ArrowUp,
  Bot,
  Lightbulb,
  Mic,
  MicOff,
  Play,
  RotateCcw,
  Square,
  TriangleAlert,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "ui";

import { ChangeCard } from "./ChangeCard";
import { CopilotAvatarSlot } from "./CopilotAvatarSlot";
import { CopilotReply } from "./CopilotReply";
import { ProjectCopilotWelcomeBody } from "./ProjectCopilotWelcome";
import { getSequence } from "@/components/interfaces/AI/GuideBubbles/guide-sequences";
import { SIDEBAR_KEYS } from "@/components/layouts/ProjectLayout/LayoutSidebar/LayoutSidebarProvider";
import { useSessionAccessTokenQuery } from "@/data/auth/session-access-token-query";
import { useCopilotSettingsQuery } from "@/data/project-copilot/copilot-settings-query";
import {
  hasAiAuth,
  type ProjectCopilotChange,
  type ProjectCopilotMessage,
  projectCopilotApi,
  ProjectCopilotError,
  streamProjectCopilotChat,
} from "@/lib/ai-api";
import { guideEngineState } from "@/state/guide-engine-state";
import { useSidebarManagerSnapshot } from "@/state/sidebar-manager-state";

/** Why the last question has no whole answer. `code` says what the person can do about it. */
type TurnNotice = { code: string; message: string };

const NEEDS_KEY = ["no_model", "no_key_for_model", "key_refused"];
const NEEDS_MODEL = ["unknown_model", "model_not_found"];

const SUGGESTIONS = [
  "Which tables can anyone read?",
  "Explain how my tables belong together",
  "What went wrong in the last hour?",
  "Which indexes am I missing?",
];

const inPanel = (
  message: ProjectCopilotMessage,
  change: ProjectCopilotChange,
) =>
  message.changes.some(({ id }) => id === change.id)
    ? {
        ...message,
        changes: message.changes.map((old) =>
          old.id === change.id ? change : old,
        ),
      }
    : message;

/**
 * The persistent Project Copilot chat panel (registered as a sidebar, so it
 * stays mounted across tab navigation).
 */
export const ProjectCopilotPanel = () => {
  const { ref } = useParams();
  const { data: token } = useSessionAccessTokenQuery();
  const { closeSidebar } = useSidebarManagerSnapshot();
  const queryClient = useQueryClient();
  const { data: settings } = useCopilotSettingsQuery({ projectRef: ref });

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ProjectCopilotMessage[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [statusTool, setStatusTool] = useState<string>("");
  const [isResetting, setIsResetting] = useState(false);
  /** The answer that is being written, before it is saved */
  const [live, setLive] = useState<{
    text: string;
    changes: ProjectCopilotChange[];
  } | null>(null);

  // Bootstrap (session get-or-create + history load)
  const [bootstrapError, setBootstrapError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [turnNotice, setTurnNotice] = useState<TurnNotice | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef<string | null>(null);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const prevRefRef = useRef<string | undefined>(undefined);

  // Ensure a session exists, then load its history. Compatible with both cloud & self-hosted
  useEffect(() => {
    let cancelled = false;
    if (!hasAiAuth(token) || !ref) return;
    if (prevRefRef.current !== undefined && prevRefRef.current !== ref) {
      abortRef.current?.abort();
      abortRef.current = null;
      sessionIdRef.current = null;
      setSessionId(null);
      setMessages([]);
      setIsStreaming(false);
      setLive(null);
      setTurnNotice(null);
    }
    prevRefRef.current = ref;
    setBootstrapError(false);
    (async () => {
      const authToken = token || "";
      const sid = (await projectCopilotApi.getSession(authToken, ref)).session
        .id;
      if (cancelled) return;
      const { messages } = await projectCopilotApi.getMessages(
        authToken,
        ref,
        sid,
      );
      if (cancelled) return;
      setSessionId(sid);
      setMessages(messages);
    })().catch((err) => {
      if (cancelled) return;
      console.error("[project-copilot] session bootstrap failed", err);
      setBootstrapError(true);
    });
    return () => {
      cancelled = true;
    };
  }, [token, ref, retryTick]);

  useEffect(
    () => () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    },
    [],
  );

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, statusTool, live]);

  // =========================================================
  // Speech-to-Text (Web Speech API, Gemini-style hands-free)
  // =========================================================
  const [isListening, setIsListening] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const recognitionRef = useRef<any>(null);
  const inputBaseRef = useRef<string>("");

  const stopListening = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    setIsListening(false);
  }, []);

  const startListening = useCallback(() => {
    setSpeechError(null);
    const SpeechRecognition =
      (window as any).SpeechRecognition ||
      (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setSpeechError(
        "Speech recognition is not supported in this browser. Please use Chrome, Safari, or Edge.",
      );
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = navigator.language || "en-US";

      // Prepend previous input if user already typed something
      inputBaseRef.current = input
        ? input.endsWith(" ")
          ? input
          : `${input} `
        : "";

      recognition.onstart = () => {
        setIsListening(true);
        setSpeechError(null);
      };

      recognition.onresult = (event: any) => {
        let interimTranscript = "";
        let finalTranscript = "";

        for (let i = 0; i < event.results.length; ++i) {
          if (event.results[i].isFinal) {
            finalTranscript += event.results[i][0].transcript + " ";
          } else {
            interimTranscript += event.results[i][0].transcript;
          }
        }

        const combined = (finalTranscript + interimTranscript).trim();
        if (combined) {
          setInput(inputBaseRef.current + combined);
        }
      };

      recognition.onerror = (event: any) => {
        console.warn("Speech recognition error:", event.error);
        if (
          event.error === "not-allowed" ||
          event.error === "service-not-allowed"
        ) {
          setSpeechError(
            "Microphone permission denied. Please allow microphone access.",
          );
          setIsListening(false);
        } else if (event.error === "no-speech") {
          // Allow pause
        } else {
          setIsListening(false);
        }
      };

      recognition.onend = () => {
        setIsListening(false);
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.error("Failed to start speech recognition:", err);
      setSpeechError("Could not initialize microphone.");
      setIsListening(false);
    }
  }, [input]);

  const toggleListening = useCallback(() => {
    if (isListening) {
      stopListening();
    } else {
      startListening();
    }
  }, [isListening, startListening, stopListening]);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const handleReset = useCallback(async () => {
    stopListening();
    if (!hasAiAuth(token) || !ref || isResetting) return;
    setIsResetting(true);
    abortRef.current?.abort();
    guideEngineState.finish();
    const current = sessionIdRef.current;
    sessionIdRef.current = null;
    setSessionId(null);
    setMessages([]);
    setInput("");
    setStatusTool("");
    setLive(null);
    setTurnNotice(null);
    setIsStreaming(false);
    try {
      const authToken = token || "";
      if (current)
        await projectCopilotApi.deleteSession(authToken, ref, current);
      const { session } = await projectCopilotApi.getSession(authToken, ref);
      if (!mountedRef.current) return;
      sessionIdRef.current = session.id;
      setSessionId(session.id);
    } catch (err) {
      if (mountedRef.current) {
        console.error("[project-copilot] reset failed", err);
        setBootstrapError(true);
      }
    } finally {
      if (mountedRef.current) setIsResetting(false);
    }
  }, [token, ref, isResetting, stopListening]);

  const send = useCallback(
    async (text: string) => {
      stopListening();
      const message = text.trim();
      if (!message || isStreaming || !hasAiAuth(token) || !ref || !sessionId)
        return;
      const turnSessionId = sessionId;
      const authToken = token || "";
      const isCurrent = () =>
        mountedRef.current && sessionIdRef.current === turnSessionId;

      setInput("");
      setIsStreaming(true);
      setStatusTool("");
      setTurnNotice(null);
      setLive({ text: "", changes: [] });

      const question: ProjectCopilotMessage = {
        id: `asked-${crypto.randomUUID()}`,
        session_id: turnSessionId,
        role: "user",
        content: message,
        guide_event: null,
        created_at: new Date().toISOString(),
        changes: [],
      };
      setMessages((prev) => [...prev, question]);

      const controller = new AbortController();
      abortRef.current = controller;
      // Kept here too, because it stays on the screen when the person presses Stop
      const answer = { text: "", changes: [] as ProjectCopilotChange[] };
      let reload = true;

      try {
        await streamProjectCopilotChat(
          authToken,
          ref,
          turnSessionId,
          { message },
          (event) => {
            if (!isCurrent()) return;
            if (event.event === "delta") {
              answer.text += event.text;
              setStatusTool("");
              setLive({ ...answer });
            } else if (event.event === "tool") {
              setStatusTool(event.label);
            } else if (event.event === "change") {
              answer.changes = [...answer.changes, event.change];
              setLive({ ...answer });
            } else if (
              event.event === "trigger_guide" &&
              getSequence(event.sequence_id)
            ) {
              guideEngineState.start(event.sequence_id, "copilot");
            }
          },
          { signal: controller.signal },
        );
      } catch (error) {
        if (!isCurrent()) return;
        if (controller.signal.aborted) {
          // Stopped by the person. The server saves the same a moment later.
          reload = false;
          setMessages((prev) => [
            ...prev,
            {
              ...question,
              id: `stopped-${question.id}`,
              role: "assistant",
              content: answer.text.trim(),
              changes: answer.changes,
            },
          ]);
        } else {
          const {
            code,
            message: reason,
            asked,
          } = error instanceof ProjectCopilotError
            ? error
            : {
                code: "failed",
                message: (error as Error).message,
                asked: false,
              };
          setTurnNotice({ code, message: reason });
          if (!asked) {
            // It never reached the chat, so the person gets the question back
            reload = false;
            setMessages((prev) => prev.filter(({ id }) => id !== question.id));
            setInput((typed) => typed || message);
          }
        }
      } finally {
        if (isCurrent()) {
          if (reload) {
            const saved = await projectCopilotApi
              .getMessages(authToken, ref, turnSessionId)
              .catch(() => null);
            if (isCurrent()) {
              setMessages(
                (prev) =>
                  saved?.messages ?? [
                    ...prev,
                    {
                      ...question,
                      id: `answer-${question.id}`,
                      role: "assistant",
                      content: answer.text,
                      changes: answer.changes,
                    },
                  ],
              );
            }
          }
          if (isCurrent()) {
            setLive(null);
            setStatusTool("");
            setIsStreaming(false);
            abortRef.current = null;
          }
        }
      }
    },
    [isStreaming, token, ref, sessionId, stopListening],
  );

  const decide = useCallback(
    async (change: ProjectCopilotChange, decision: "run" | "dismiss") => {
      if (!ref) return;
      const show = (now: ProjectCopilotChange) =>
        setMessages((prev) => prev.map((message) => inPanel(message, now)));
      try {
        const { change: decided } = await projectCopilotApi.decide(
          token || "",
          ref,
          change.id,
          decision,
        );
        show(decided);
        if (decision === "run") {
          // The pages beside the panel show the database as it was before
          void queryClient.invalidateQueries({ queryKey: ["projects", ref] });
        }
      } catch (error) {
        toast.error((error as Error).message);
        // Somebody may have decided in another window, so show what is true now
        const current = sessionIdRef.current;
        if (!current) return;
        const saved = await projectCopilotApi
          .getMessages(token || "", ref, current)
          .catch(() => null);
        if (saved && mountedRef.current && sessionIdRef.current === current) {
          setMessages(saved.messages);
        }
      }
    },
    [ref, token, queryClient],
  );

  const model =
    settings?.model === "auto"
      ? settings.auto
      : settings?.models.find(
          ({ id, available }) => id === settings.model && available,
        )?.id;
  const modelLabel =
    settings?.models.find(({ id }) => id === model)?.label ??
    (settings ? "No model" : "");
  /** Known before the first question: it would only be refused */
  const setup: TurnNotice | null =
    settings?.problem ??
    (settings && !model
      ? {
          code: "no_model",
          message:
            settings.model === "auto"
              ? "Copilot needs an AI model. Add the key of an AI provider to this project first."
              : "The model that was chosen for Copilot has no key in this project.",
        }
      : null);
  const notice = turnNotice ?? setup;

  return (
    <div
      className="flex flex-col h-full bg-studio"
      role="complementary"
      aria-label="Project Copilot"
    >
      {/* Header with single InteractiveCopilotAvatar on top left */}
      <div className="flex items-center justify-between px-4 h-12 border-b border-default flex-shrink-0">
        <div className="flex items-center gap-x-2.5">
          <CopilotAvatarSlot />
          <h2 className="text-sm font-semibold text-foreground">
            Project Copilot
          </h2>
        </div>
        <div className="flex items-center gap-x-0.5">
          <Button
            type="text"
            size="tiny"
            className="px-1"
            onClick={handleReset}
            loading={isResetting}
            disabled={isResetting}
            aria-label="Start a new chat"
            icon={<RotateCcw size={15} />}
          />
          <Button
            type="text"
            size="tiny"
            className="px-1"
            onClick={() => closeSidebar(SIDEBAR_KEYS.PROJECT_COPILOT)}
            aria-label="Close copilot"
            icon={<X size={16} />}
          />
        </div>
      </div>

      <p className="px-4 py-1.5 text-xs text-foreground-lighter border-b border-default flex-shrink-0">
        This chat is yours. What Copilot looks up goes to the provider of its AI
        model.
      </p>

      {/* Main Chat Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-y-4">
        {bootstrapError && !sessionId && (
          <div
            className="self-start max-w-[95%] flex flex-col gap-y-2 rounded-md border border-warning-500 bg-warning-200 px-3 py-2.5"
            role="alert"
          >
            <div className="flex items-start gap-x-1.5">
              <TriangleAlert
                size={14}
                className="mt-0.5 flex-shrink-0 text-warning-600"
              />
              <p className="text-xs text-warning-600">
                Could not connect to Project Copilot. Check your connection or
                try again.
              </p>
            </div>
            <div className="self-end">
              <Button
                type="default"
                size="tiny"
                icon={<RotateCcw size={12} />}
                onClick={() => setRetryTick((t: number) => t + 1)}
              >
                Retry
              </Button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-y-4" aria-live="polite">
          {messages.length === 0 && !live && !bootstrapError && (
            <ProjectCopilotWelcomeBody
              onStartGuide={(id) => guideEngineState.start(id, "welcome")}
            />
          )}

          {messages.map((m: ProjectCopilotMessage) => {
            const seq =
              m.guide_event?.sequence_id !== undefined
                ? getSequence(m.guide_event.sequence_id)
                : undefined;
            return (
              <div
                key={m.id}
                className={
                  m.role === "user"
                    ? "self-end max-w-[85%] bg-surface-300 rounded-2xl px-3.5 py-2.5 text-foreground shadow-2xs"
                    : "self-start w-full"
                }
              >
                {m.role === "user" ? (
                  <p className="text-xs text-foreground whitespace-pre-wrap break-words leading-relaxed">
                    {m.content}
                  </p>
                ) : (
                  <div className="flex items-start gap-x-2.5">
                    <div className="w-5 h-5 rounded-md bg-foreground text-background flex items-center justify-center shrink-0 shadow-2xs mt-0.5">
                      <Bot size={11} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-y-2.5">
                      {m.content && <CopilotReply>{m.content}</CopilotReply>}
                      {m.changes.map((change) => (
                        <ChangeCard
                          key={change.id}
                          change={change}
                          canDecide={!isStreaming}
                          onDecide={decide}
                          onAskForFix={() =>
                            void send(
                              `"${change.title}" failed. Look why, and show me a corrected change.`,
                            )
                          }
                        />
                      ))}
                    </div>
                  </div>
                )}
                {seq && (
                  <Button
                    type="default"
                    size="tiny"
                    className="mt-2 ml-7"
                    icon={<Play size={12} />}
                    onClick={() => guideEngineState.start(seq.id, "replay")}
                  >
                    Replay: {seq.title}
                  </Button>
                )}
              </div>
            );
          })}
        </div>

        {live && (
          <div
            className="self-start w-full flex flex-col gap-y-2.5"
            aria-live="off"
          >
            {live.text && (
              <div className="pl-7">
                <CopilotReply>{live.text}</CopilotReply>
              </div>
            )}
            {live.changes.map((change) => (
              <div key={change.id} className="pl-7">
                <ChangeCard
                  change={change}
                  canDecide={false}
                  onDecide={decide}
                  onAskForFix={() => undefined}
                />
              </div>
            ))}
            <div className="flex items-center gap-x-2">
              <Bot
                size={13}
                className="text-brand-500 animate-pulse"
                aria-hidden
              />
              <p className="text-xs text-foreground-lighter">
                {statusTool || (live.text ? "Writing…" : "Thinking…")}
              </p>
            </div>
          </div>
        )}

        {notice && !isStreaming && (
          <div
            className="self-start w-full flex flex-col gap-y-2 rounded-md border border-warning-500 bg-warning-200 px-3 py-2.5"
            role="status"
          >
            <div className="flex items-start gap-x-1.5">
              <TriangleAlert
                size={13}
                className="mt-0.5 flex-shrink-0 text-warning-600"
              />
              <p className="text-xs text-warning-600 break-words min-w-0">
                {notice.message}
              </p>
            </div>
            {NEEDS_KEY.includes(notice.code) && (
              <Button
                asChild
                type="default"
                size="tiny"
                className="self-start ml-5"
              >
                <Link href={`/project/${ref}/settings/llm-keys`}>
                  Open LLM provider keys
                </Link>
              </Button>
            )}
            {NEEDS_MODEL.includes(notice.code) && (
              <Button
                asChild
                type="default"
                size="tiny"
                className="self-start ml-5"
              >
                <Link href={`/project/${ref}/settings/copilot`}>
                  Choose another model
                </Link>
              </Button>
            )}
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* ========================================================= */}
      {/* GEMINI-STYLE CHAT TRAY (User screenshot 2 inspired)       */}
      {/* ========================================================= */}
      <div className="p-3 border-t border-default/40 bg-surface-100/30 flex-shrink-0">
        <form
          className={cn(
            "relative rounded-[22px] border bg-white dark:bg-[#191a1d] shadow-[0_4px_20px_rgba(0,0,0,0.06)] transition-all p-2.5 space-y-2",
            isListening
              ? "border-red-500/50 ring-2 ring-red-500/20"
              : "border-neutral-200 dark:border-neutral-800 focus-within:ring-2 focus-within:ring-brand-500/25 focus-within:border-brand-500/80",
          )}
          onSubmit={(e: React.FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            void send(input);
          }}
        >
          {/* Text input area */}
          <textarea
            aria-label="Message Project Copilot"
            value={input}
            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
              setInput(e.target.value)
            }
            onKeyDown={(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
            rows={
              input.split("\n").length > 2
                ? Math.min(5, input.split("\n").length)
                : 2
            }
            placeholder={
              isListening
                ? "Listening… Speak whatever you like hands-free…"
                : sessionId
                  ? "Ask about your project, or say what to change…"
                  : isResetting
                    ? "Connecting…"
                    : "Ask Copilot anything…"
            }
            className="w-full resize-none bg-transparent px-1.5 text-xs text-foreground placeholder:text-foreground-lighter/60 focus:outline-none leading-relaxed"
            disabled={isStreaming}
          />

          {/* Gemini-style Live Audio Wave / Listening Banner */}
          {isListening && (
            <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 text-[11px] animate-in fade-in duration-200">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500" />
              </span>
              <span className="font-medium tracking-tight">
                Listening hands-free… Speak now
              </span>
              {/* Animated audio equalizer wave */}
              <div className="flex items-center gap-0.5 ml-auto">
                <span className="w-0.5 h-2.5 bg-red-500 rounded-full animate-[pulse_0.5s_ease-in-out_infinite]" />
                <span className="w-0.5 h-4 bg-red-500 rounded-full animate-[pulse_0.7s_ease-in-out_infinite_0.1s]" />
                <span className="w-0.5 h-1.5 bg-red-500 rounded-full animate-[pulse_0.4s_ease-in-out_infinite_0.2s]" />
                <span className="w-0.5 h-3.5 bg-red-500 rounded-full animate-[pulse_0.6s_ease-in-out_infinite_0.3s]" />
                <span className="w-0.5 h-2 bg-red-500 rounded-full animate-[pulse_0.5s_ease-in-out_infinite_0.15s]" />
              </div>
            </div>
          )}

          {speechError && (
            <div className="px-2 py-1 rounded-lg bg-warning-200/60 border border-warning-400 text-warning-700 dark:text-warning-300 text-[10px]">
              {speechError}
            </div>
          )}

          {/* Bottom Controls Row inside Tray */}
          <div className="flex items-center justify-between pt-1">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="text"
                  size="tiny"
                  icon={<Lightbulb size={13} />}
                  disabled={isStreaming || !sessionId}
                >
                  Ideas
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-64">
                {SUGGESTIONS.map((suggestion) => (
                  <DropdownMenuItem
                    key={suggestion}
                    onSelect={() => void send(suggestion)}
                  >
                    {suggestion}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Right: Model Tag + Speech-to-Text Mic Button + Send Button */}
            <div className="flex items-center gap-1.5">
              {modelLabel && (
                <Link
                  href={`/project/${ref}/settings/copilot`}
                  title="The AI model that answers. Open its settings."
                  className="max-w-[130px] truncate text-xs text-foreground-lighter hover:text-foreground px-1.5 py-0.5 rounded"
                >
                  {modelLabel}
                </Link>
              )}

              {/* Gemini-inspired Speech-to-Text Microphone Button */}
              <button
                type="button"
                onClick={toggleListening}
                disabled={isStreaming}
                title={
                  isListening ? "Stop listening" : "Speech to text (hands-free)"
                }
                aria-label={
                  isListening ? "Stop listening" : "Speech to text (hands-free)"
                }
                className={cn(
                  "w-7 h-7 rounded-full flex items-center justify-center transition-all active:scale-95 shadow-xs",
                  isListening
                    ? "bg-red-500 text-white shadow-red-500/30 animate-pulse"
                    : "bg-surface-200 hover:bg-surface-300 text-foreground-lighter hover:text-foreground",
                )}
              >
                {isListening ? (
                  <MicOff size={14} strokeWidth={2} />
                ) : (
                  <Mic size={14} strokeWidth={2} />
                )}
              </button>

              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  aria-label="Stop the answer"
                  className="w-7 h-7 rounded-full bg-foreground text-background hover:opacity-90 active:scale-95 flex items-center justify-center transition shadow-xs"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!input.trim() || !sessionId}
                  aria-label="Send message"
                  className="w-7 h-7 rounded-full bg-foreground text-background hover:opacity-90 active:scale-95 flex items-center justify-center transition disabled:opacity-30 disabled:cursor-not-allowed shadow-xs"
                >
                  <ArrowUp size={14} strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </form>

        <p className="text-xs text-foreground-lighter text-center mt-2 select-none">
          Copilot can make mistakes. It changes nothing until you press Run.
        </p>
      </div>
    </div>
  );
};



import { useEffect, useState } from "react";
import { useProjectSupabaseClient } from "@/hooks/ai/useProjectSupabaseClient";
import { agentHooksApi, hasAiAuth, type AgentHook } from "@/lib/ai-api";
import { orchestrationsApi } from "@/lib/ai-api/orchestrations-api";
import { KeyValueEditor } from "@/components/interfaces/AI/Agents/KeyValueEditor";
import { SavedHeaders } from "@/components/interfaces/AI/Agents/SavedHeaders";
import { describeRules, ruleCondition } from "./hook-config";

const HOOK_EVENTS = ["PreToolUse", "PostToolUse", "PreResponse", "OnRunStart", "OnRunComplete"];
const HOOK_TYPES = ["approval", "http", "rule"];

interface HooksTabProps {
  agentId: string;
  orchestrationId?: string;
}

export function HooksTab({ agentId, orchestrationId }: HooksTabProps) {
  const { token, ref, isReady } = useProjectSupabaseClient();

  const [hooks, setHooks] = useState<AgentHook[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add hook form
  const [showAdd, setShowAdd] = useState(false);
  const [newEvent, setNewEvent] = useState("PreToolUse");
  const [newMatcher, setNewMatcher] = useState("");
  const [newType, setNewType] = useState("approval");
  const [isAdding, setIsAdding] = useState(false);

  // Type-specific config state
  const [approvalMessage, setApprovalMessage] = useState("");
  const [httpUrl, setHttpUrl] = useState("");
  const [httpTimeout, setHttpTimeout] = useState(10);
  const [httpHeaders, setHttpHeaders] = useState<Record<string, string>>({});
  // A new http hook fails closed by default (the switch is off). Turning it on keeps the
  // historic behaviour of letting the call through when the endpoint can't be reached.
  const [httpLetThroughOnError, setHttpLetThroughOnError] = useState(false);
  const [ruleField, setRuleField] = useState("");
  const [ruleOperator, setRuleOperator] = useState("CONTAINS");
  const [ruleValue, setRuleValue] = useState("");
  const [ruleMessage, setRuleMessage] = useState("");

  const events = orchestrationId
    ? [...HOOK_EVENTS, "OnDelegation"]
    : HOOK_EVENTS;

  const fetchHooks = async (showLoading = false) => {
    if (!isReady || !hasAiAuth(token)) return;
    if (showLoading) setIsLoading(true);
    try {
      const res = orchestrationId
        ? await orchestrationsApi.listHooks(token, ref, orchestrationId)
        : await agentHooksApi.list(token, ref, agentId);
      setHooks(res.hooks);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load hooks");
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchHooks(true);
  }, [isReady, token, agentId, orchestrationId]);

  const buildConfig = (): Record<string, unknown> => {
    switch (newType) {
      case "approval":
        return { message: approvalMessage };
      case "http":
        return {
          url: httpUrl,
          timeout_seconds: httpTimeout,
          ...(Object.keys(httpHeaders).length > 0 && { headers: httpHeaders }),
          on_error: httpLetThroughOnError ? "allow" : "block",
        };
      case "rule":
        return {
          condition: ruleCondition(ruleField, ruleOperator, ruleValue),
          action: "deny",
          ...(ruleMessage.trim() && { message: ruleMessage }),
        };
      default:
        return {};
    }
  };

  const handleAdd = async () => {
    if (!hasAiAuth(token)) return;
    setIsAdding(true);
    try {
      const data = {
        event: newEvent,
        matcher: newMatcher || undefined,
        type: newType,
        config: buildConfig(),
      };
      if (orchestrationId) {
        await orchestrationsApi.addHook(token, ref, orchestrationId, data);
      } else {
        await agentHooksApi.add(token, ref, agentId, data);
      }
      setShowAdd(false);
      resetForm();
      await fetchHooks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add hook");
    } finally {
      setIsAdding(false);
    }
  };

  const handleRemove = async (hookId: string) => {
    if (!hasAiAuth(token) || !confirm("Remove this hook?")) return;
    try {
      if (orchestrationId) {
        await orchestrationsApi.removeHook(token, ref, orchestrationId, hookId);
      } else {
        await agentHooksApi.remove(token, ref, agentId, hookId);
      }
      await fetchHooks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove hook");
    }
  };

  const setOnError = async (hookId: string, onError: "block" | "allow") => {
    if (!hasAiAuth(token)) return;
    try {
      if (orchestrationId) {
        await orchestrationsApi.setHookOnError(token, ref, orchestrationId, hookId, onError);
      } else {
        await agentHooksApi.setOnError(token, ref, agentId, hookId, onError);
      }
      await fetchHooks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update hook");
    }
  };

  // Events where a hook can actually block the call; only there does letting a failed
  // guard through matter, so only there do we mark a hook as letting calls through.
  const BLOCKING_EVENTS = ["PreToolUse", "OnRunStart", "OnDelegation", "PreResponse"];
  const isFailOpenGuard = (hook: AgentHook): boolean =>
    hook.type === "http" &&
    BLOCKING_EVENTS.includes(hook.event) &&
    (hook.config as Record<string, unknown>)?.on_error !== "block";

  const failOpenGuards = hooks.filter(isFailOpenGuard);

  const switchAllToBlocking = async () => {
    if (!hasAiAuth(token) || failOpenGuards.length === 0) return;
    // The hook list does not carry recent-failure counts, so warn in one sentence that calls
    // will stop while a guard can't be reached rather than quote a number we don't have.
    if (
      !confirm(
        `Make ${failOpenGuards.length} guard${failOpenGuards.length > 1 ? "s" : ""} block the call ` +
          `whenever they can't be reached? While a guard's endpoint is down, the calls it guards ` +
          `will stop until it's back.`
      )
    )
      return;
    for (const h of failOpenGuards) {
      await setOnError(h.id, "block");
    }
  };

  const resetForm = () => {
    setNewEvent("PreToolUse");
    setNewMatcher("");
    setNewType("approval");
    setApprovalMessage("");
    setHttpUrl("");
    setHttpTimeout(10);
    setHttpHeaders({});
    setHttpLetThroughOnError(false);
    setRuleField("");
    setRuleOperator("CONTAINS");
    setRuleValue("");
    setRuleMessage("");
  };

  // Group hooks by event
  const hooksByEvent: Record<string, AgentHook[]> = {};
  for (const hook of hooks) {
    if (!hooksByEvent[hook.event]) hooksByEvent[hook.event] = [];
    hooksByEvent[hook.event].push(hook);
  }

  const describeHook = (hook: AgentHook): string => {
    const matcher = hook.matcher || "* (all tools)";
    const cfg = hook.config as Record<string, string>;
    switch (hook.type) {
      case "approval":
        return `${matcher} → approval — "${cfg.message || ""}"`;
      case "http":
        return `${matcher} → http — ${cfg.url || ""}`;
      case "rule":
        return `${matcher} → rule — ${describeRules(hook.config)} → deny`;
      default:
        return `${matcher} → ${hook.type}`;
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin h-6 w-6 border-2 border-brand-400 border-t-transparent rounded-full" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="p-3 bg-destructive-200 border border-destructive-300 rounded-lg text-sm text-destructive-600">
          {error}
          <button onClick={() => setError(null)} className="ml-2 underline">Dismiss</button>
        </div>
      )}

      {/* Some guards still let the call through when they can't be reached. Offer to switch
          them all over in one press; each can also be switched on its own row below. */}
      {failOpenGuards.length > 0 && (
        <div className="p-3 bg-warning-200 border border-warning-300 rounded-lg text-sm text-warning-600 flex items-center justify-between gap-3">
          <span>
            {failOpenGuards.length} guard{failOpenGuards.length > 1 ? "s" : ""} let the call
            through when the endpoint can&apos;t be reached. Make them block instead.
          </span>
          <button
            onClick={switchAllToBlocking}
            className="whitespace-nowrap px-3 py-1.5 bg-warning-600 text-white rounded-md text-xs font-medium hover:bg-warning-700"
          >
            Make all blocking
          </button>
        </div>
      )}

      {/* Hooks grouped by event */}
      {Object.keys(hooksByEvent).length === 0 ? (
        <p className="text-sm text-foreground-muted">No hooks configured.</p>
      ) : (
        <div className="space-y-4">
          {Object.entries(hooksByEvent).map(([event, eventHooks]) => (
            <div key={event}>
              <h4 className="text-sm font-medium text-foreground mb-2">{event}</h4>
              <div className="space-y-1 ml-4">
                {eventHooks.map((hook) => (
                  <div
                    key={hook.id}
                    className={`flex items-center justify-between py-2 px-3 rounded-md text-sm ${
                      hook.type === "approval"
                        ? "bg-blue-500/5 border border-blue-500/20"
                        : "bg-surface-100 border border-muted"
                    }`}
                  >
                    <div className="min-w-0">
                      <span className="text-foreground font-mono text-xs">
                        {hook.type === "approval" && "🛡 "}
                        {describeHook(hook)}
                        {isFailOpenGuard(hook) && (
                          <span className="ml-2 text-warning-600" title="Lets the call through when the endpoint can't be reached">
                            ⚠ lets calls through on error
                          </span>
                        )}
                        {hook.type === "http" &&
                          BLOCKING_EVENTS.includes(hook.event) &&
                          (hook.config as Record<string, unknown>)?.on_error === "block" && (
                            <span className="ml-2 text-brand-500" title="Blocks the call when the endpoint can't be reached">
                              ✓ blocks on error
                            </span>
                          )}
                      </span>
                      {hook.type === "http" && (
                        <SavedHeaders
                          headers={hook.config.headers as Record<string, string> | undefined}
                          unreadable={hook.config_headers_unreadable}
                          readOnlyHint="Remove this hook and add it again with its headers."
                        />
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      {isFailOpenGuard(hook) && (
                        <button
                          onClick={() => setOnError(hook.id, "block")}
                          className="text-xs text-warning-600 hover:text-warning-700 whitespace-nowrap"
                        >
                          Make blocking
                        </button>
                      )}
                      <button
                        onClick={() => handleRemove(hook.id)}
                        className="text-xs text-foreground-muted hover:text-destructive-600"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add hook form */}
      {showAdd ? (
        <div className="p-4 bg-surface-100 border border-default rounded-xl space-y-4">
          <h4 className="text-sm font-medium text-foreground">Add Hook</h4>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-foreground-lighter mb-1">Event</label>
              <select
                value={newEvent}
                onChange={(e) => setNewEvent(e.target.value)}
                className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
              >
                {events.map((e) => (
                  <option key={e} value={e}>{e}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-foreground-lighter mb-1">Tool matcher (blank = all)</label>
              <input
                type="text"
                value={newMatcher}
                onChange={(e) => setNewMatcher(e.target.value)}
                placeholder="database_write"
                className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-foreground-lighter mb-1">Type</label>
            <select
              value={newType}
              onChange={(e) => setNewType(e.target.value)}
              className="w-full max-w-xs px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
            >
              {HOOK_TYPES.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </div>

          {/* Type-specific config */}
          {newType === "approval" && (
            <div>
              <label className="block text-xs text-foreground-lighter mb-1">Approval message</label>
              <input
                type="text"
                value={approvalMessage}
                onChange={(e) => setApprovalMessage(e.target.value)}
                placeholder="Agent wants to modify the database"
                className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
              />
            </div>
          )}
          {newType === "http" && (
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-foreground-lighter mb-1">Webhook URL</label>
                <input
                  type="text"
                  value={httpUrl}
                  onChange={(e) => setHttpUrl(e.target.value)}
                  placeholder="https://api.example.com/hook"
                  className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
                />
              </div>
              <div>
                <label className="block text-xs text-foreground-lighter mb-1">Timeout (s)</label>
                <input
                  type="number"
                  value={httpTimeout}
                  onChange={(e) => setHttpTimeout(parseInt(e.target.value) || 10)}
                  className="w-32 px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
                />
              </div>
              <div>
                <label className="block text-xs text-foreground-lighter mb-1">Headers (optional)</label>
                <KeyValueEditor value={httpHeaders} onChange={setHttpHeaders} />
              </div>
              <label className="flex items-start gap-2 text-xs text-foreground-lighter">
                <input
                  type="checkbox"
                  checked={httpLetThroughOnError}
                  onChange={(e) => setHttpLetThroughOnError(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Let the call through if this endpoint can&apos;t be reached. Leave off (the
                  default) and the call is blocked whenever the guard errors or times out; a
                  reply of {'{"action":"deny"}'} always blocks either way.
                </span>
              </label>
            </div>
          )}
          {newType === "rule" && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-foreground-lighter mb-1">Field</label>
                  <input
                    type="text"
                    value={ruleField}
                    onChange={(e) => setRuleField(e.target.value)}
                    placeholder="query"
                    className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
                  />
                </div>
                <div>
                  <label className="block text-xs text-foreground-lighter mb-1">Operator</label>
                  <select
                    value={ruleOperator}
                    onChange={(e) => setRuleOperator(e.target.value)}
                    className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
                  >
                    <option value="CONTAINS">CONTAINS</option>
                    <option value="NOT_CONTAINS">NOT CONTAINS</option>
                    <option value="STARTS_WITH">STARTS WITH</option>
                    <option value="MATCHES">MATCHES (regex)</option>
                    <option value="IN">IN (comma-sep)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-foreground-lighter mb-1">Value</label>
                  <input
                    type="text"
                    value={ruleValue}
                    onChange={(e) => setRuleValue(e.target.value)}
                    className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-brand-400"
                  />
                </div>
              </div>
              <p className="text-xs text-foreground-lighter">
                The field is one of the tool&apos;s inputs, such as query or url. For PostToolUse it is
                output, which is what the tool answered.
              </p>
              <div>
                <label className="block text-xs text-foreground-lighter mb-1">Denial message</label>
                <input
                  type="text"
                  value={ruleMessage}
                  onChange={(e) => setRuleMessage(e.target.value)}
                  placeholder="This action is not allowed"
                  className="w-full px-3 py-2 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
                />
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleAdd}
              disabled={isAdding}
              className="px-4 py-2 bg-[#17181A] text-white hover:bg-black dark:bg-white dark:text-black dark:hover:bg-neutral-200 disabled:opacity-50 text-sm font-medium rounded-full shadow-none whitespace-nowrap transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted focus-visible:ring-offset-2"
            >
              {isAdding ? "Adding..." : "Add Hook"}
            </button>
            <button
              onClick={() => { setShowAdd(false); resetForm(); }}
              className="px-4 py-2 bg-surface-200 hover:bg-surface-300 text-foreground text-sm rounded-md transition"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          onClick={() => setShowAdd(true)}
          className="text-sm text-brand-600 hover:text-brand-600"
        >
          + Add Hook
        </button>
      )}
    </div>
  );
}



import { useState } from "react";
import { Button } from "ui";

import { lineCount, ProgramText, VisibleText } from "@/components/interfaces/AI/Shared/ProgramText";

/** A program with more lines than this does not fit into its box, so the button names them all. */
const LINES_IN_VIEW = 15;

interface ApprovalCardProps {
  runId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  message: string;
  onApprove: (runId: string, approved: boolean, reason?: string) => Promise<void>;
  resolved?: boolean;
  resolvedAction?: "approved" | "denied";
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The files a program gets, as bucket/path. Anything else is shown as it was sent. */
function fileNames(value: unknown): string {
  if (!Array.isArray(value)) return asText(value);
  return value
    .map((file) =>
      typeof file?.bucket === "string" && typeof file?.path === "string"
        ? `${file.bucket}/${file.path}`
        : asText(file)
    )
    .join(", ");
}

export function ApprovalCard({
  runId,
  toolName,
  toolInput,
  message,
  onApprove,
  resolved,
  resolvedAction,
}: ApprovalCardProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [denyReason, setDenyReason] = useState("");

  const handleAction = async (approved: boolean) => {
    setIsSubmitting(true);
    try {
      await onApprove(runId, approved, approved ? undefined : denyReason || undefined);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (resolved) {
    return (
      <div className={`p-4 rounded-lg border text-sm ${
        resolvedAction === "approved"
          ? "bg-green-500/5 border-green-500/20 text-green-700"
          : "bg-destructive-200 border-destructive-300 text-destructive-600"
      }`}>
        {resolvedAction === "approved" ? "✓ Approved" : "✗ Denied"}: {toolName}
      </div>
    );
  }

  // A person has to be able to read what they say yes to
  const program =
    toolName === "code_execute" && typeof toolInput.code === "string" ? toolInput.code : null;
  const lines = program === null ? 0 : lineCount(program);
  const inputs = Object.entries(toolInput).filter(([key]) => program === null || key !== "code");

  return (
    <div className="p-4 bg-amber-500/5 border border-amber-500/20 rounded-lg space-y-3">
      <div className="flex items-center gap-2">
        <span className="text-warning font-medium text-sm">⚠ Approval Required</span>
      </div>

      <div className="text-sm space-y-1">
        <div>
          <span className="text-foreground-muted">Tool:</span>{" "}
          <span className="font-mono text-foreground">{toolName}</span>
        </div>
        {program !== null && (
          <ProgramText code={program} />
        )}
        {inputs.map(([key, value]) => (
          <div key={key}>
            <span className="text-foreground-muted capitalize"><VisibleText text={key} />:</span>{" "}
            <code className="text-xs bg-surface-200 px-1 rounded text-foreground break-words">
              <VisibleText text={program !== null && key === "files" ? fileNames(value) : asText(value)} />
            </code>
          </div>
        ))}
      </div>

      {message && (
        <p className="text-sm text-foreground-lighter italic">&quot;<VisibleText text={message} />&quot;</p>
      )}

      <div className="space-y-2">
        <div className="flex gap-2">
          <Button type="primary" size="small" onClick={() => handleAction(true)} disabled={isSubmitting}>
            {lines > LINES_IN_VIEW ? `Approve all ${lines.toLocaleString("en-US")} lines` : "Approve"}
          </Button>
          <Button type="default" size="small" onClick={() => handleAction(false)} disabled={isSubmitting}>
            Deny
          </Button>
        </div>
        <input
          type="text"
          value={denyReason}
          onChange={(e) => setDenyReason(e.target.value)}
          placeholder="Optional: reason for denial"
          className="w-full px-3 py-1.5 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
        />
      </div>
    </div>
  );
}

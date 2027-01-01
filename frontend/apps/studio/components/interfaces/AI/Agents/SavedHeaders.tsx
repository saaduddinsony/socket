import { useState } from "react";
import { KeyValueEditor } from "@/components/interfaces/AI/Agents/KeyValueEditor";

interface SavedHeadersProps {
  /** Name and what the service sends back for it: a placeholder, never the value */
  headers: Record<string, string> | null | undefined;
  /** The service has headers here that it can't read, so calls go without them */
  unreadable?: boolean;
  /** Saves the whole set. Leave it out where headers can only be looked at. */
  onSave?: (headers: Record<string, string>) => Promise<void>;
  /** What to do about unreadable headers where they can't be changed in place */
  readOnlyHint?: string;
}

/** Which headers a server, tool or hook has, and a way to replace them without seeing their values. */
export function SavedHeaders({ headers, unreadable, onSave, readOnlyHint }: SavedHeadersProps) {
  const saved = headers ?? {};
  const names = Object.keys(saved);

  const [isOpen, setIsOpen] = useState(false);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [added, setAdded] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);

  const close = () => {
    setIsOpen(false);
    setTyped({});
    setRemoved([]);
    setAdded({});
  };

  const save = async () => {
    if (!onSave) return;
    setIsSaving(true);
    try {
      // What was not typed again goes back as it came, which keeps the saved value
      const kept = names
        .filter((name) => !removed.includes(name))
        .map((name) => [name, typed[name] || saved[name]] as const);
      await onSave({ ...Object.fromEntries(kept), ...added });
      close();
    } catch {
      // The caller shows the error; what was typed stays
    } finally {
      setIsSaving(false);
    }
  };

  if (names.length === 0 && !unreadable && !onSave) return null;

  return (
    <div className="mt-2 text-xs">
      {unreadable && (
        <p role="alert" className="text-warning">
          The saved headers can&apos;t be read, so calls go without them.{" "}
          {onSave ? "Enter them again." : readOnlyHint}
        </p>
      )}
      {!isOpen && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-foreground-lighter">
          {!unreadable && (
            <span className="break-all">
              {names.length > 0 ? `Headers set: ${names.join(", ")}` : "No headers"}
            </span>
          )}
          {onSave && (
            <button
              type="button"
              onClick={() => setIsOpen(true)}
              className="text-foreground underline underline-offset-2"
            >
              {unreadable ? "Enter headers" : names.length > 0 ? "Change headers" : "Add headers"}
            </button>
          )}
        </div>
      )}
      {isOpen && (
        <div className="mt-2 space-y-3 rounded-md border border-default p-3">
          {names
            .filter((name) => !removed.includes(name))
            .map((name) => (
              <div key={name} className="flex flex-wrap items-center gap-2">
                <label htmlFor={`header-${name}`} className="min-w-[8rem] break-all text-foreground">
                  {name}
                </label>
                <input
                  id={`header-${name}`}
                  type="password"
                  autoComplete="off"
                  value={typed[name] ?? ""}
                  onChange={(e) => setTyped({ ...typed, [name]: e.target.value })}
                  placeholder="Saved. Type to replace it"
                  className="min-w-[10rem] flex-1 px-3 py-1.5 bg-surface-200 border border-default rounded-md text-sm text-foreground placeholder-foreground-muted focus:outline-none focus:ring-2 focus:ring-brand-400"
                />
                <button
                  type="button"
                  onClick={() => setRemoved([...removed, name])}
                  className="text-foreground-muted hover:text-destructive-600"
                >
                  Remove
                </button>
              </div>
            ))}
          <KeyValueEditor value={added} onChange={setAdded} keyPlaceholder="Header" />
          <div className="flex gap-3">
            <button
              type="button"
              onClick={save}
              disabled={isSaving}
              className="text-sm font-medium text-foreground disabled:opacity-50"
            >
              {isSaving ? "Saving..." : "Save headers"}
            </button>
            <button type="button" onClick={close} className="text-sm text-foreground-muted">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

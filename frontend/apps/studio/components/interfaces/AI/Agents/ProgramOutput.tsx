export interface ProgramResult {
  status: string;
  stdout: string;
  stderr: string;
  error?: string;
  seconds?: number;
  files: Array<{ name: string; size: number; url?: string }>;
  notes: string[];
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** What code_execute answered, or null when it is something else, such as a refusal. */
export function readProgramResult(output: unknown): ProgramResult | null {
  if (typeof output !== "string") return null;
  let parsed: any;
  try {
    parsed = JSON.parse(output);
  } catch {
    // Cut short on its way here: shown as it is
    return null;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.status !== "string") return null;
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  return {
    status: parsed.status,
    stdout: text(parsed.stdout),
    stderr: text(parsed.stderr),
    error: text(parsed.error) || undefined,
    seconds: typeof parsed.seconds === "number" ? parsed.seconds : undefined,
    files: files
      .filter((file: any) => file && typeof file.name === "string")
      .map((file: any) => ({
        name: file.name,
        size: typeof file.size === "number" ? file.size : 0,
        // Nothing but a web address becomes a link
        url: /^https?:\/\//.test(text(file.url)) ? file.url : undefined,
      })),
    notes: Array.isArray(parsed.file_notes) ? parsed.file_notes.map(text).filter(Boolean) : [],
  };
}

const sizeText = (bytes: number) =>
  bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

const BLOCK =
  "bg-surface-200 px-2 py-1.5 rounded text-[11px] whitespace-pre-wrap break-words max-h-[300px] overflow-y-auto";

export function ProgramOutput({ result }: { result: ProgramResult }) {
  return (
    <div className="mt-1 space-y-1.5">
      {result.stdout && <pre className={`${BLOCK} text-foreground-light`}>{result.stdout}</pre>}
      {result.stderr && <pre className={`${BLOCK} text-foreground-muted`}>{result.stderr}</pre>}
      {result.error && <pre className={`${BLOCK} text-destructive-600`}>{result.error}</pre>}
      {!result.stdout && !result.stderr && !result.error && (
        <p className="text-foreground-muted">The program printed nothing.</p>
      )}
      {result.files.length > 0 && (
        <ul className="space-y-0.5">
          {result.files.map((file) => (
            <li key={file.name} className="text-foreground-light">
              {file.url ? (
                <a href={file.url} target="_blank" rel="noreferrer noopener" className="underline">
                  {file.name}
                </a>
              ) : (
                file.name
              )}{" "}
              <span className="text-foreground-muted">{sizeText(file.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {result.notes.map((note) => (
        <p key={note} className="text-foreground-muted">
          {note}
        </p>
      ))}
    </div>
  );
}

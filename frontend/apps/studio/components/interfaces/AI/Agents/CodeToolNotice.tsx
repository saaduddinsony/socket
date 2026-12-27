import Link from "next/link";
import { useCodeRunnerQuery } from "@/data/projects/code-runner-query";

interface CodeToolNoticeProps {
  projectRef?: string;
  asksFirst: boolean;
  /** Assigned tools that this agent could send data out with */
  webTools: string[];
}

/** Whether the code_execute tool of an agent works right now, and what to think about. */
export function CodeToolNotice({ projectRef, asksFirst, webTools }: CodeToolNoticeProps) {
  const { data } = useCodeRunnerQuery(projectRef);
  const settings = (
    <Link
      href={`/project/${projectRef}/settings/general#services`}
      className="underline text-foreground hover:text-brand-600"
    >
      Project Settings
    </Link>
  );

  return (
    <div className="space-y-1 text-xs text-foreground-muted">
      {data && data.state === "running" && !data.aiOutdated && (
        <p>
          Programs have no network and no access to the database. Files they write are kept in a
          private bucket, <code>agent-files</code>, or <code>agent-files-private</code> if you made
          the first one public.
        </p>
      )}
      {data && data.state === "starting" && <p>The code runner of this project is starting.</p>}
      {data && data.state !== "running" && data.state !== "starting" && (
        <p className="text-warning">
          This tool does nothing yet: the code runner is off. Switch it on under {settings}.
        </p>
      )}
      {data && data.state === "running" && data.aiOutdated && (
        <p className="text-warning">
          This tool does nothing yet: update the services of this project under {settings} first.
        </p>
      )}
      {!asksFirst && <p className="text-warning">Programs run without anybody seeing them first.</p>}
      {webTools.length > 0 && (
        <p className="text-warning">
          This agent also has {webTools.join(", ")}. A program can&apos;t send anything out, but
          the agent can. Think about whether one agent should have both.
        </p>
      )}
    </div>
  );
}

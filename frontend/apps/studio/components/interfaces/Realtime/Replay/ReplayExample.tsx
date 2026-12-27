import { useState } from "react";
import {
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
} from "ui";
import { CodeBlock } from "ui-patterns/CodeBlock";

import {
  REPLAY_WINDOWS,
  replayExample,
  type ReplayAccess,
} from "./Replay.utils";

/** Ready-made client code. How far back to go is written in the app, so it is chosen here. */
export const ReplayExample = ({ access }: { access: ReplayAccess }) => {
  const [seconds, setSeconds] = useState<number>(REPLAY_WINDOWS[1].seconds);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-foreground-light">
          Replay messages for
        </span>
        <Select_Shadcn_
          value={String(seconds)}
          onValueChange={(value) => setSeconds(Number(value))}
        >
          <SelectTrigger_Shadcn_
            className="w-52"
            aria-label="Replay messages for"
          >
            <SelectValue_Shadcn_ />
          </SelectTrigger_Shadcn_>
          <SelectContent_Shadcn_>
            {REPLAY_WINDOWS.map((window) => (
              <SelectItem_Shadcn_
                key={window.seconds}
                value={String(window.seconds)}
              >
                {window.label}
              </SelectItem_Shadcn_>
            ))}
          </SelectContent_Shadcn_>
        </Select_Shadcn_>
      </div>
      <CodeBlock language="js" hideLineNumbers className="max-h-[480px]">
        {replayExample(access, seconds)}
      </CodeBlock>
    </div>
  );
};

import type { Components } from "react-markdown";

import { MarkdownText } from "@/components/interfaces/AI/Shared/MarkdownText";

/**
 * No pictures and no links. What Copilot looked up may hold text from strangers, and a picture
 * or a link in an answer could carry something of the project to an address they chose.
 */
const components: Components = {
  img: () => null,
  a: ({ children }) => <>{children}</>,
};

export const CopilotReply = ({ children }: { children: string }) => (
  <MarkdownText
    className="text-xs text-foreground leading-relaxed"
    disableMath
    components={components}
  >
    {children}
  </MarkdownText>
);

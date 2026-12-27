import { useMemo } from "react";
import type { Components } from "react-markdown";

import { CitationBadge } from "@/components/CitationBadge";
import {
  citationsAsLinks,
  parseCitationHref,
  splitCitationMarks,
} from "@/components/interfaces/AI/Shared/citations";
import { MarkdownText } from "@/components/interfaces/AI/Shared/MarkdownText";
import type { Citation } from "@/lib/ai-api";
import { useMarkdownState } from "@/state/markdown-state";

interface CitationTextProps {
  children: string;
  citations?: Citation[];
  className?: string;
  forceRaw?: boolean;
}

export function CitationText({ children, citations, className, forceRaw }: CitationTextProps) {
  const { renderMarkdown } = useMarkdownState();
  const byKey = useMemo(
    () => new Map((citations ?? []).map((citation) => [String(citation.key), citation])),
    [citations]
  );
  // The answer is one piece of Markdown, so a list or a bold phrase with a mark inside it
  // stays whole. The marks travel through the renderer as links and come out as badges.
  const components = useMemo<Components>(
    () => ({
      a({ node: _node, href, children: linkText, ...rest }) {
        const mark = parseCitationHref(href);
        const citation = mark && byKey.get(mark.key);
        if (citation) return <CitationBadge citation={citation} nth={mark.nth} />;
        return (
          <a href={href} {...rest}>
            {linkText}
          </a>
        );
      },
    }),
    [byKey]
  );

  if (byKey.size === 0) {
    return (
      <MarkdownText className={className} forceRaw={forceRaw}>
        {children}
      </MarkdownText>
    );
  }

  if (forceRaw || !renderMarkdown) {
    return (
      <div className={`whitespace-pre-wrap break-words ${className ?? ""}`}>
        {splitCitationMarks(children, citations ?? []).map((part, index) => {
          if (typeof part === "string") return <span key={index}>{part}</span>;
          const citation = byKey.get(part.key);
          return citation ? (
            <CitationBadge key={index} citation={citation} nth={part.nth} />
          ) : null;
        })}
      </div>
    );
  }

  return (
    <MarkdownText className={className} components={components}>
      {citationsAsLinks(children, citations ?? [])}
    </MarkdownText>
  );
}

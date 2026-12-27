"use client";

import { useParams } from "common";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { citedPages, formatPages } from "@/components/interfaces/AI/Shared/citations";
import type { Citation } from "@/lib/ai-api";
import {
  Popover_Shadcn_ as Popover,
  PopoverContent_Shadcn_ as PopoverContent,
  PopoverTrigger_Shadcn_ as PopoverTrigger,
} from "ui";

interface CitationBadgeProps {
  citation: Citation;
  /** Which mention of this citation in the answer it is, counted from 0. */
  nth?: number;
}

export function CitationBadge({ citation, nth = 0 }: CitationBadgeProps) {
  const [open, setOpen] = useState(false);
  const { ref } = useParams();

  const { page, pages } = citedPages(citation, nth);
  const isTool = citation.kind === "tool_call";
  const name =
    citation.source_name || citation.title || (isTool && citation.tool_name) || "Unknown source";
  // The passage starts on its first page, so with a known page show what was found on it
  const excerpt =
    (page != null && citation.page_excerpts?.[page]) || citation.text_excerpt || citation.text;
  const webUrl = /^https?:\/\//i.test(citation.url ?? "") ? citation.url : undefined;
  // The page that is known, or the first of the range
  const openPage = page ?? pages[0];
  const label = page != null ? `Citation ${citation.key}, page ${page}` : `Citation ${citation.key}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="mx-0.5 inline-flex items-center gap-1 whitespace-nowrap rounded border border-strong bg-surface-100 px-1.5 align-baseline text-xs font-medium leading-5 text-foreground hover:bg-surface-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
        >
          {citation.key}
          {page != null && <span className="font-normal text-foreground-light">p. {page}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] text-sm" side="top" align="start">
        <div className="space-y-2">
          <div>
            <p className="break-words font-medium text-foreground">{name}</p>
            {page != null ? (
              <p className="text-xs text-foreground-light">Page {page}</p>
            ) : (
              pages.length > 0 && (
                <p className="text-xs text-foreground-light">
                  {pages.length === 1
                    ? `Page ${pages[0]}`
                    : `Somewhere on pages ${formatPages(pages)}`}
                </p>
              )
            )}
          </div>
          {excerpt && (
            <p className="line-clamp-4 whitespace-pre-line break-words text-xs leading-relaxed text-foreground-light">
              {excerpt}
            </p>
          )}
          {ref && citation.source_id && (
            <Link
              href={`/project/${ref}/sources/${citation.source_id}${openPage ? `?page=${openPage}` : ""}`}
              target="_blank"
              className="inline-flex items-center gap-1 text-xs text-foreground underline underline-offset-2"
            >
              {openPage ? `Open page ${openPage}` : "Open the source"}
              <ExternalLink size={12} aria-hidden />
            </Link>
          )}
          {!citation.source_id && webUrl && (
            <a
              href={webUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 text-xs text-foreground underline underline-offset-2"
            >
              Open the page
              <ExternalLink size={12} aria-hidden />
            </a>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

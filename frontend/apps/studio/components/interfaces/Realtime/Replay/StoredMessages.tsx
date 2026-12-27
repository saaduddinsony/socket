import { useDebounce } from "@uidotdev/usehooks";
import { ChevronRight, RefreshCw, Search } from "lucide-react";
import { Fragment, useState } from "react";
import {
  Button,
  Card,
  cn,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "ui";
import { Input } from "ui-patterns/DataInputs/Input";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";
import { TimestampInfo } from "ui-patterns/TimestampInfo";

import {
  formatPayload,
  STORED_COUNT_LIMIT,
  STORED_MESSAGES_PAGE,
} from "./Replay.utils";
import AlertError from "@/components/ui/AlertError";
import { useStoredMessagesQuery } from "@/data/realtime/replay-query";
import { formatBytes } from "@/lib/helpers";

interface StoredMessagesProps {
  projectRef: string;
  connectionString?: string | null;
}

const plural = (count: number, word: string) =>
  `${count.toLocaleString("en")} ${word}${count === 1 ? "" : "s"}`;

export const StoredMessages = ({
  projectRef,
  connectionString,
}: StoredMessagesProps) => {
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string>();
  const channel = useDebounce(search, 300).trim();

  const { data, error, isPending, isFetching, refetch } =
    useStoredMessagesQuery({
      projectRef,
      connectionString,
      channel,
    });

  const summary = !data
    ? ""
    : data.count > STORED_COUNT_LIMIT
      ? `More than ${plural(STORED_COUNT_LIMIT, "message")}, ${formatBytes(data.bytes)}`
      : `${plural(data.count, "message")} on ${plural(data.channels, "channel")}, ${formatBytes(data.bytes)}`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input
          size="tiny"
          icon={<Search />}
          className="w-full sm:w-64"
          placeholder="Channel name starts with"
          aria-label="Channel name starts with"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="flex items-center gap-3">
          <p className="text-sm text-foreground-light" aria-live="polite">
            {summary}
          </p>
          <Button
            type="default"
            icon={<RefreshCw />}
            loading={isFetching && !isPending}
            onClick={() => refetch()}
          >
            Refresh
          </Button>
        </div>
      </div>

      {isPending ? (
        <GenericSkeletonLoader />
      ) : error ? (
        <AlertError
          error={error}
          subject="The stored messages could not be read"
        />
      ) : (
        <Card>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>Sent</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Event</TableHead>
                <TableHead className="hidden md:table-cell">
                  Can be replayed until
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.messages.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={5}
                    className="py-6 text-center text-sm text-foreground-light"
                  >
                    {channel
                      ? `No stored message is on a channel that starts with "${channel}"`
                      : "Nothing is stored. A message shows here when an app sends it with persist."}
                  </TableCell>
                </TableRow>
              )}
              {data.messages.map((message) => {
                const isOpen = openId === message.id;
                return (
                  <Fragment key={message.id}>
                    <TableRow>
                      <TableCell className="pr-0">
                        <Button
                          type="text"
                          className="px-1"
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? "Hide" : "Show"} the message on ${message.topic}`}
                          icon={
                            <ChevronRight
                              className={cn(
                                "transition-transform",
                                isOpen && "rotate-90",
                              )}
                            />
                          }
                          onClick={() =>
                            setOpenId(isOpen ? undefined : message.id)
                          }
                        />
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <TimestampInfo
                          className="text-sm"
                          utcTimestamp={message.inserted_at}
                        />
                      </TableCell>
                      <TableCell
                        className="max-w-40 truncate font-mono"
                        title={message.topic}
                      >
                        {message.topic}
                      </TableCell>
                      <TableCell
                        className="max-w-40 truncate"
                        title={message.event ?? undefined}
                      >
                        {message.event}
                      </TableCell>
                      <TableCell className="hidden whitespace-nowrap md:table-cell">
                        {message.expires_at ? (
                          <TimestampInfo
                            className="text-sm"
                            utcTimestamp={message.expires_at}
                          />
                        ) : (
                          <span className="text-foreground-light">
                            It is cleaned up
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                    {isOpen && (
                      <TableRow>
                        <TableCell colSpan={5} className="bg-surface-75">
                          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs text-foreground">
                            {formatPayload(message)}
                          </pre>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
      {!!data && data.count > data.messages.length && (
        <p className="text-sm text-foreground-light">
          The newest {STORED_MESSAGES_PAGE} are listed. Search for a channel to
          see others.
        </p>
      )}
    </div>
  );
};

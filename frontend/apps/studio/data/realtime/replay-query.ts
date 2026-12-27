import { useQuery } from "@tanstack/react-query";

import { realtimeKeys } from "./keys";
import {
  REPLAY_FACTS_SQL,
  storedMessagesSql,
  type ReplayFacts,
  type StoredMessagesPage,
} from "@/components/interfaces/Realtime/Replay/Replay.utils";
import { executeSql } from "@/data/sql/execute-sql-query";
import type { ResponseError, UseCustomQueryOptions } from "@/types";

type ReplayVariables = {
  projectRef?: string;
  connectionString?: string | null;
};

export async function getReplayFacts(
  { projectRef, connectionString }: ReplayVariables,
  signal?: AbortSignal,
) {
  const { result } = await executeSql<ReplayFacts[]>(
    {
      projectRef,
      connectionString,
      sql: REPLAY_FACTS_SQL,
      queryKey: ["realtime-replay"],
    },
    signal,
  );
  return result[0];
}

/** Whether this project's Realtime can replay, and who may use it. */
export const useReplayFactsQuery = <TData = ReplayFacts>(
  { projectRef, connectionString }: ReplayVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<ReplayFacts, ResponseError, TData> = {},
) =>
  useQuery<ReplayFacts, ResponseError, TData>({
    queryKey: realtimeKeys.replay(projectRef),
    queryFn: ({ signal }) =>
      getReplayFacts({ projectRef, connectionString }, signal),
    enabled: enabled && typeof projectRef !== "undefined",
    ...options,
  });

export async function getStoredMessages(
  {
    projectRef,
    connectionString,
    channel,
  }: ReplayVariables & { channel?: string },
  signal?: AbortSignal,
) {
  const { result } = await executeSql<StoredMessagesPage[]>(
    {
      projectRef,
      connectionString,
      sql: storedMessagesSql(channel),
      queryKey: ["realtime-replay-messages"],
    },
    signal,
  );
  return result[0];
}

/** The newest messages a client could still be sent. */
export const useStoredMessagesQuery = <TData = StoredMessagesPage>(
  {
    projectRef,
    connectionString,
    channel,
  }: ReplayVariables & { channel?: string },
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<StoredMessagesPage, ResponseError, TData> = {},
) =>
  useQuery<StoredMessagesPage, ResponseError, TData>({
    queryKey: realtimeKeys.replayMessages(projectRef, channel),
    queryFn: ({ signal }) =>
      getStoredMessages({ projectRef, connectionString, channel }, signal),
    enabled: enabled && typeof projectRef !== "undefined",
    ...options,
  });

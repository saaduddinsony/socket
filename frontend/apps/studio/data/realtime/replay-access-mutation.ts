import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { realtimeKeys } from "./keys";
import {
  saveAccessSql,
  TURN_OFF_SQL,
  TURN_ON_SQL,
  type ReplayAccess,
} from "@/components/interfaces/Realtime/Replay/Replay.utils";
import { databasePoliciesKeys } from "@/data/database-policies/keys";
import { executeSql } from "@/data/sql/execute-sql-query";
import type { ResponseError, UseCustomMutationOptions } from "@/types";

export type ReplayChange =
  | { type: "save"; access: ReplayAccess }
  | { type: "turn-on" }
  | { type: "turn-off" };

type ReplayAccessVariables = {
  projectRef: string;
  connectionString?: string | null;
  change: ReplayChange;
};

export async function updateReplayAccess({
  projectRef,
  connectionString,
  change,
}: ReplayAccessVariables) {
  const sql =
    change.type === "save"
      ? saveAccessSql(change.access)
      : change.type === "turn-off"
        ? TURN_OFF_SQL
        : TURN_ON_SQL;
  await executeSql({
    projectRef,
    connectionString,
    sql,
    queryKey: ["realtime-replay-access"],
  });
}

export const useReplayAccessMutation = ({
  onSuccess,
  onError,
  ...options
}: Omit<
  UseCustomMutationOptions<void, ResponseError, ReplayAccessVariables>,
  "mutationFn"
> = {}) => {
  const queryClient = useQueryClient();

  return useMutation<void, ResponseError, ReplayAccessVariables>({
    mutationFn: updateReplayAccess,
    async onSuccess(...args) {
      const [, { projectRef }] = args;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: realtimeKeys.replay(projectRef),
        }),
        queryClient.invalidateQueries({
          queryKey: databasePoliciesKeys.list(projectRef),
        }),
      ]);
      await onSuccess?.(...args);
    },
    async onError(...args) {
      if (onError) await onError(...args);
      else toast.error(`Replay was not changed: ${args[0].message}`);
    },
    ...options,
  });
};

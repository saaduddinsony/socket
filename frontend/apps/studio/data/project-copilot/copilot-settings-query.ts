import { useQuery } from "@tanstack/react-query";

import { useSessionAccessTokenQuery } from "@/data/auth/session-access-token-query";
import { hasAiAuth, projectCopilotApi } from "@/lib/ai-api";

export const copilotSettingsKey = (projectRef: string | undefined) =>
  ["projects", projectRef, "copilot-settings"] as const;

/** Which model answers in Project Copilot, and whether it may read rows */
export const useCopilotSettingsQuery = ({
  projectRef,
}: {
  projectRef?: string;
}) => {
  const { data: token } = useSessionAccessTokenQuery();
  return useQuery({
    queryKey: copilotSettingsKey(projectRef),
    queryFn: () => projectCopilotApi.getSettings(token || "", projectRef!),
    enabled: !!projectRef && hasAiAuth(token),
    // A key may have been added on the page beside the panel
    staleTime: 0,
    retry: false,
  });
};

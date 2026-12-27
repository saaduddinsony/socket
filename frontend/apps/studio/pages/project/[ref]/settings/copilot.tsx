import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useParams } from "common";
import { Bot } from "lucide-react";
import Link from "next/link";
import { useId } from "react";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Switch,
} from "ui";
import { Admonition } from "ui-patterns/admonition";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";

import { InteractiveCopilotAvatar } from "@/components/interfaces/AI/ProjectCopilot/InteractiveCopilotAvatar";
import DefaultLayout from "@/components/layouts/DefaultLayout";
import { SIDEBAR_KEYS } from "@/components/layouts/ProjectLayout/LayoutSidebar/LayoutSidebarProvider";
import { SettingsLayout } from "@/components/layouts/ProjectSettingsLayout/SettingsLayout";
import { useSessionAccessTokenQuery } from "@/data/auth/session-access-token-query";
import {
  copilotSettingsKey,
  useCopilotSettingsQuery,
} from "@/data/project-copilot/copilot-settings-query";
import { projectCopilotApi, type ProjectCopilotSettings } from "@/lib/ai-api";
import { useSidebarManagerSnapshot } from "@/state/sidebar-manager-state";
import type { NextPageWithLayout } from "@/types";

const CopilotSettingsPage: NextPageWithLayout = () => {
  const { ref } = useParams();
  const { openSidebar } = useSidebarManagerSnapshot();

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-4xl mx-auto py-8 px-6 space-y-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <InteractiveCopilotAvatar size="small" isAwake={true} />
              <h2 className="text-lg font-semibold text-foreground">
                Project Copilot
              </h2>
            </div>
            <p className="text-sm text-foreground-light max-w-xl">
              Answers questions about this project with an AI model of your own
              provider. It looks up tables, policies, functions and logs with
              the role of the person who asks. It shows every change first, and
              nothing runs until that person presses Run.
            </p>
          </div>
          <Button
            type="default"
            size="tiny"
            className="self-start"
            icon={<Bot size={14} />}
            onClick={() => openSidebar(SIDEBAR_KEYS.PROJECT_COPILOT)}
          >
            Open Copilot
          </Button>
        </div>
        {ref && <CopilotSettings projectRef={ref} />}
      </div>
    </div>
  );
};

function CopilotSettings({ projectRef }: { projectRef: string }) {
  const id = useId();
  const queryClient = useQueryClient();
  const { data: token } = useSessionAccessTokenQuery();
  const { data, error, isPending } = useCopilotSettingsQuery({ projectRef });
  const { mutate: save, isPending: isSaving } = useMutation({
    mutationFn: (
      settings: Partial<Pick<ProjectCopilotSettings, "model" | "read_rows">>,
    ) => projectCopilotApi.saveSettings(token || "", projectRef, settings),
    onSuccess: () => toast.success("Saved"),
    onError: (failure) => toast.error(failure.message),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: copilotSettingsKey(projectRef),
      }),
  });

  if (isPending) return <GenericSkeletonLoader />;
  if (error) {
    return (
      <Admonition
        type="warning"
        title="The settings of Project Copilot did not load"
        description={error.message}
      />
    );
  }

  const { models, auto, model, read_rows, problem } = data;
  const automatic = models.find((option) => option.id === auto)?.label;
  const chosen = models.find((option) => option.id === model);
  const ready = !problem && (model === "auto" ? !!auto : !!chosen?.available);

  return (
    <div className="space-y-6">
      {problem && (
        <Admonition
          type="warning"
          title="Project Copilot can't answer now"
          description={problem.message}
        />
      )}
      {!problem && !ready && (
        <Admonition
          type="note"
          title="Project Copilot has no model yet"
          description={
            <>
              It gives no answers until this project has the key of an AI
              provider.{" "}
              <Link
                className="underline underline-offset-2 text-foreground"
                href={`/project/${projectRef}/settings/llm-keys`}
              >
                Add a key under LLM provider keys
              </Link>
            </>
          }
        />
      )}
      <Card>
        <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-0.5">
            <label htmlFor={`${id}-model`} className="text-sm text-foreground">
              Model
            </label>
            <p className="text-sm text-foreground-light">
              Your provider bills its use to your own key.
            </p>
          </div>
          <Select_Shadcn_
            value={model}
            disabled={isSaving || !!problem}
            onValueChange={(value) => save({ model: value })}
          >
            <SelectTrigger_Shadcn_
              id={`${id}-model`}
              className="w-full sm:w-72"
            >
              <SelectValue_Shadcn_ placeholder={model} />
            </SelectTrigger_Shadcn_>
            <SelectContent_Shadcn_>
              <SelectItem_Shadcn_ value="auto">
                {automatic ? `Automatic (now ${automatic})` : "Automatic"}
              </SelectItem_Shadcn_>
              {models.map((option) => (
                <SelectItem_Shadcn_
                  key={option.id}
                  value={option.id}
                  disabled={!option.available && option.id !== model}
                >
                  {option.available ? option.label : `${option.label} (no key)`}
                </SelectItem_Shadcn_>
              ))}
            </SelectContent_Shadcn_>
          </Select_Shadcn_>
        </CardContent>
        <CardContent className="flex items-center justify-between gap-6">
          <div className="space-y-0.5">
            <label htmlFor={`${id}-rows`} className="text-sm text-foreground">
              Copilot may read rows
            </label>
            <p
              id={`${id}-rows-about`}
              className="text-sm text-foreground-light"
            >
              Rows of your tables then go to the provider of the model when a
              question needs them, up to 50 at a time. Columns that hold
              passwords, keys or tokens stay hidden. When this is off, Copilot
              sees only how your tables are built.
            </p>
          </div>
          <Switch
            id={`${id}-rows`}
            aria-describedby={`${id}-rows-about`}
            checked={read_rows}
            disabled={isSaving}
            onCheckedChange={(checked) => save({ read_rows: checked })}
          />
        </CardContent>
      </Card>
      <p className="text-sm text-foreground-lighter">
        Only administrators and owners can change this page. Lines of your logs
        also go to the provider when a question needs them.
      </p>
    </div>
  );
}

CopilotSettingsPage.getLayout = (page) => (
  <DefaultLayout>
    <SettingsLayout title="Project Copilot">{page}</SettingsLayout>
  </DefaultLayout>
);

export default CopilotSettingsPage;

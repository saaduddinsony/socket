import { PermissionAction } from "@supabase/shared-types/out/constants";
import { useParams } from "common";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { Button, Card, CardContent, Switch } from "ui";
import { Admonition } from "ui-patterns/admonition";
import { ConfirmationModal } from "ui-patterns/Dialogs/ConfirmationModal";
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from "ui-patterns/PageSection";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";

import { DEFAULT_REPLAY_ACCESS, readReplayState } from "./Replay.utils";
import { ReplayAccessForm } from "./ReplayAccessForm";
import { ReplayExample } from "./ReplayExample";
import { StoredMessages } from "./StoredMessages";
import AlertError from "@/components/ui/AlertError";
import { useReplayAccessMutation } from "@/data/realtime/replay-access-mutation";
import { useReplayFactsQuery } from "@/data/realtime/replay-query";
import { useAsyncCheckPermissions } from "@/hooks/misc/useCheckPermissions";
import { useSelectedProjectQuery } from "@/hooks/misc/useSelectedProject";

export const RealtimeReplay = () => {
  const { ref } = useParams();
  const { data: project } = useSelectedProjectQuery();
  const connectionString = project?.connectionString;
  const [confirmingOff, setConfirmingOff] = useState(false);

  const { can: canEdit } = useAsyncCheckPermissions(
    PermissionAction.TENANT_SQL_ADMIN_WRITE,
    "policies",
  );

  const {
    data: state,
    error,
    isPending,
  } = useReplayFactsQuery(
    { projectRef: ref, connectionString },
    { enabled: !!project, select: readReplayState },
  );
  const { mutate: change, isPending: isChanging } = useReplayAccessMutation({
    onSuccess: (_, variables) => {
      setConfirmingOff(false);
      toast.success(
        variables.change.type === "turn-off"
          ? "Apps can no longer store messages"
          : "Apps can store messages again",
      );
    },
  });

  if (error) {
    return (
      <PageSection>
        <PageSectionContent>
          <AlertError error={error} subject="Replay could not be read" />
        </PageSectionContent>
      </PageSection>
    );
  }

  if (isPending || !ref) {
    return (
      <PageSection>
        <PageSectionContent>
          <GenericSkeletonLoader />
        </PageSectionContent>
      </PageSection>
    );
  }

  if (state.status === "unsupported") {
    return (
      <PageSection>
        <PageSectionContent>
          <Admonition
            type="default"
            title="This project's Realtime cannot replay messages yet"
            description="Replay needs Realtime 2.180.0 or newer. If Socket was updated a moment ago, Realtime may still be changing its tables: reload this page in a minute."
          />
        </PageSectionContent>
      </PageSection>
    );
  }

  const isSetUp = state.status !== "not-set-up";
  const policiesUrl = `/project/${ref}/realtime/policies`;

  return (
    <>
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Access</PageSectionTitle>
            <PageSectionDescription>
              Saved as row security policies in this project&apos;s database.
              Apps that are connected already keep the access they have until
              they connect again.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent className="flex flex-col gap-4">
          {isSetUp && (
            <Card>
              <CardContent className="flex items-center justify-between gap-6">
                <div className="flex flex-col gap-1">
                  <p className="text-sm text-foreground">
                    Apps can store messages
                  </p>
                  <p className="text-sm text-foreground-light">
                    {state.status === "on"
                      ? "On, for the people and channels below."
                      : "Off. Channels still work, and nothing apps send is stored."}
                  </p>
                </div>
                <Switch
                  aria-label="Apps can store messages"
                  checked={state.status === "on"}
                  disabled={!canEdit || isChanging}
                  onCheckedChange={(on) =>
                    on
                      ? change({
                          projectRef: ref,
                          connectionString,
                          change: { type: "turn-on" },
                        })
                      : setConfirmingOff(true)
                  }
                />
              </CardContent>
            </Card>
          )}

          {state.editedByHand && (
            <Admonition
              type="warning"
              title="These policies were changed somewhere else"
              description="This page cannot show what they allow now. Saving here replaces the two policies that start with “Socket Replay”."
            />
          )}

          <ReplayAccessForm
            projectRef={ref}
            connectionString={connectionString}
            access={state.access}
            isSetUp={isSetUp}
            canEdit={canEdit}
          />

          {state.otherPolicies.length > 0 && (
            <Admonition
              type="default"
              title="Other policies count too"
              description={`These also decide who may join private channels or send on them: ${state.otherPolicies.join(", ")}.`}
            >
              <Button asChild type="default" className="mt-2">
                <Link href={policiesUrl}>Open Policies</Link>
              </Button>
            </Admonition>
          )}
        </PageSectionContent>
      </PageSection>

      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Stored messages</PageSectionTitle>
            <PageSectionDescription>
              What an app could still be sent. Realtime deletes messages by
              itself after three days.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          <StoredMessages
            projectRef={ref}
            connectionString={connectionString}
          />
        </PageSectionContent>
      </PageSection>

      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Use it in your app</PageSectionTitle>
            <PageSectionDescription>
              Your app asks for the messages it missed when it joins, and
              decides how long each message it sends can be replayed.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          <ReplayExample access={state.access ?? DEFAULT_REPLAY_ACCESS} />
        </PageSectionContent>
      </PageSection>

      <ConfirmationModal
        visible={confirmingOff}
        title="Stop apps from storing messages?"
        confirmLabel="Stop storing"
        confirmLabelLoading="Stopping"
        loading={isChanging}
        onCancel={() => setConfirmingOff(false)}
        onConfirm={() =>
          change({
            projectRef: ref,
            connectionString,
            change: { type: "turn-off" },
          })
        }
      >
        <p className="text-sm text-foreground-light">
          This covers every private channel, whatever other policies allow.
          Channels keep working, and messages stored already can be replayed
          until they expire. Your own server, with the service role key, and
          your database can still store messages.
        </p>
      </ConfirmationModal>
    </>
  );
};

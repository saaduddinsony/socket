import { useParams } from "common";
import { Plus, Table2, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button, Card, CardContent } from "ui";
import { CodeBlock } from "ui-patterns/CodeBlock";
import { Input } from "ui-patterns/DataInputs/Input";
import { ConfirmationModal } from "ui-patterns/Dialogs/ConfirmationModal";
import { PageContainer } from "ui-patterns/PageContainer";
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from "ui-patterns/PageSection";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";

import { AnalyticsBucketsUnavailable } from "./AnalyticsBuckets";
import { BackLink, NameDialog } from "./shared";
import { icebergUsageSnippet } from "./snippets";
import AlertError from "@/components/ui/AlertError";
import {
  useBucketFeaturesQuery,
  useCreateNamespace,
  useDeleteIcebergTable,
  useDeleteNamespace,
  useSocketNamespacesQuery,
} from "@/data/storage/socket-buckets";

type PendingDelete =
  | { kind: "namespace"; namespace: string }
  | { kind: "table"; namespace: string; table: string };

const ConnectionField = ({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) => (
  <div className="flex flex-col gap-y-1.5">
    <p className="text-sm text-foreground-light">{label}</p>
    <Input readOnly copy value={value} className="font-mono text-xs" />
    {hint && <p className="text-xs text-foreground-lighter">{hint}</p>}
  </div>
);

export const SocketAnalyticsBucketDetails = ({
  bucket,
}: {
  bucket: string;
}) => {
  const { ref } = useParams();
  const features = useBucketFeaturesQuery(ref);
  const isOn = features.data?.analytics.state === "on";
  const namespaces = useSocketNamespacesQuery(ref, isOn ? bucket : undefined);
  const createNamespace = useCreateNamespace(ref, bucket);
  const deleteNamespace = useDeleteNamespace(ref, bucket);
  const deleteTable = useDeleteIcebergTable(ref, bucket);

  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<PendingDelete>();

  const connection = features.data?.connection;
  const list = namespaces.data ?? [];
  const deleting = deleteNamespace.isPending || deleteTable.isPending;

  const confirmDelete = () => {
    if (!pending) return;
    const done = (what: string) => ({
      onSuccess: () => {
        toast.success(`Deleted ${what}`);
        setPending(undefined);
      },
      onError: (error: Error) =>
        toast.error(`Could not delete ${what}: ${error.message}`),
    });
    if (pending.kind === "table") {
      deleteTable.mutate(
        { namespace: pending.namespace, table: pending.table },
        done(`table ${pending.namespace}.${pending.table}`),
      );
    } else {
      deleteNamespace.mutate(
        pending.namespace,
        done(`namespace ${pending.namespace}`),
      );
    }
  };

  return (
    <PageContainer>
      <PageSection>
        <PageSectionContent className="flex flex-col gap-y-4">
          <BackLink href={`/project/${ref}/storage/analytics`}>
            All analytics buckets
          </BackLink>
          {features.isPending && <GenericSkeletonLoader />}
          {features.isError && (
            <AlertError
              error={features.error}
              subject="Failed to ask the storage service"
            />
          )}
          {features.isSuccess && !isOn && (
            <AnalyticsBucketsUnavailable analytics={features.data.analytics} />
          )}
        </PageSectionContent>
      </PageSection>

      {isOn && (
        <>
          <PageSection>
            <PageSectionMeta>
              <PageSectionSummary>
                <PageSectionTitle>Tables</PageSectionTitle>
                <PageSectionDescription>
                  Tables are grouped in namespaces. Apps create tables and write
                  rows; here you can see what exists and remove it.
                </PageSectionDescription>
              </PageSectionSummary>
            </PageSectionMeta>
            <PageSectionContent className="flex flex-col gap-y-4">
              {namespaces.isPending && <GenericSkeletonLoader />}
              {namespaces.isError && (
                <AlertError
                  error={namespaces.error}
                  subject="Failed to load the bucket's tables"
                />
              )}
              {namespaces.isSuccess && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm text-foreground-light">
                      {list.length === 0
                        ? "No namespaces yet"
                        : `${list.length} ${list.length === 1 ? "namespace" : "namespaces"}`}
                    </p>
                    <Button
                      type="primary"
                      icon={<Plus size={14} />}
                      onClick={() => setCreating(true)}
                    >
                      New namespace
                    </Button>
                  </div>
                  {list.map((namespace) => (
                    <Card key={namespace.name}>
                      <CardContent className="flex flex-col gap-y-3 p-5">
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-medium text-foreground truncate">
                            {namespace.name}
                          </p>
                          <Button
                            type="text"
                            className="px-1.5"
                            aria-label={`Delete namespace ${namespace.name}`}
                            icon={<Trash2 size={14} />}
                            disabled={namespace.tables.length > 0}
                            title={
                              namespace.tables.length > 0
                                ? "Delete its tables first"
                                : "Delete namespace"
                            }
                            onClick={() =>
                              setPending({
                                kind: "namespace",
                                namespace: namespace.name,
                              })
                            }
                          />
                        </div>
                        {namespace.tables.length === 0 ? (
                          <p className="text-sm text-foreground-lighter">
                            No tables yet
                          </p>
                        ) : (
                          <ul className="flex flex-col divide-y divide-border">
                            {namespace.tables.map((table) => (
                              <li
                                key={table}
                                className="flex items-center justify-between gap-2 py-2"
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <Table2
                                    size={14}
                                    className="text-foreground-muted shrink-0"
                                  />
                                  <span className="font-mono text-sm truncate">
                                    {table}
                                  </span>
                                </span>
                                <Button
                                  type="text"
                                  className="px-1.5"
                                  aria-label={`Delete table ${namespace.name}.${table}`}
                                  icon={<Trash2 size={14} />}
                                  onClick={() =>
                                    setPending({
                                      kind: "table",
                                      namespace: namespace.name,
                                      table,
                                    })
                                  }
                                />
                              </li>
                            ))}
                          </ul>
                        )}
                      </CardContent>
                    </Card>
                  ))}
                </>
              )}
            </PageSectionContent>
          </PageSection>

          {connection && (
            <PageSection>
              <PageSectionMeta>
                <PageSectionSummary>
                  <PageSectionTitle>Connect</PageSectionTitle>
                  <PageSectionDescription>
                    Any tool that speaks the Iceberg REST catalog can use this
                    bucket. Call it from your server: it answers the service key
                    only.
                  </PageSectionDescription>
                </PageSectionSummary>
              </PageSectionMeta>
              <PageSectionContent className="flex flex-col gap-y-6">
                <Card>
                  <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-5 p-5">
                    <ConnectionField
                      label="Catalog address"
                      value={connection.catalogUrl}
                      hint="Token: this project's service key"
                    />
                    <ConnectionField label="Warehouse" value={bucket} />
                    <ConnectionField
                      label="S3 address"
                      value={connection.s3Url}
                      hint="Path style, region as below"
                    />
                    <ConnectionField
                      label="S3 region"
                      value={connection.s3Region}
                    />
                    <ConnectionField
                      label="S3 access key ID"
                      value={connection.s3AccessKeyId}
                      hint="Secret access key: the anon key. Session token: the service key."
                    />
                  </CardContent>
                </Card>
                <CodeBlock
                  language="python"
                  hideLineNumbers
                  className="p-4"
                  value={icebergUsageSnippet({ bucket, ...connection })}
                />
              </PageSectionContent>
            </PageSection>
          )}
        </>
      )}

      <NameDialog
        visible={creating}
        title="New namespace"
        label="Namespace name"
        placeholder="web"
        confirmLabel="Create namespace"
        loading={createNamespace.isPending}
        error={createNamespace.error?.message}
        onCancel={() => {
          setCreating(false);
          createNamespace.reset();
        }}
        onConfirm={(name) =>
          createNamespace.mutate(name, {
            onSuccess: () => {
              toast.success(`Created namespace ${name}`);
              setCreating(false);
            },
          })
        }
      />

      <ConfirmationModal
        visible={!!pending}
        variant="destructive"
        title={
          pending?.kind === "table"
            ? `Delete table ${pending.namespace}.${pending.table}`
            : `Delete namespace ${pending?.namespace ?? ""}`
        }
        confirmLabel="Delete"
        confirmLabelLoading="Deleting"
        loading={deleting}
        alert={
          pending?.kind === "table"
            ? {
                title: "The table and all of its data files are deleted",
                description: "This cannot be undone.",
              }
            : undefined
        }
        onCancel={() => setPending(undefined)}
        onConfirm={confirmDelete}
      />
    </PageContainer>
  );
};

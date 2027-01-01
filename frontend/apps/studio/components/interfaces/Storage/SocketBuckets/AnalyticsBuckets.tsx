import { useParams } from "common";
import { AnalyticsBucket as AnalyticsBucketIcon } from "icons";
import { ChevronRight, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "ui";
import { EmptyStatePresentational } from "ui-patterns";
import { Admonition } from "ui-patterns/admonition";
import { CodeBlock } from "ui-patterns/CodeBlock";
import { PageContainer } from "ui-patterns/PageContainer";
import { PageSection, PageSectionContent } from "ui-patterns/PageSection";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";

import { NameDialog } from "./shared";
import AlertError from "@/components/ui/AlertError";
import { TextConfirmModal } from "@/components/ui/TextConfirmModalWrapper";
import {
  useBucketFeaturesQuery,
  useCreateAnalyticsBucket,
  useDeleteAnalyticsBucket,
  useSocketAnalyticsBucketsQuery,
  type BucketFeatures,
} from "@/data/storage/socket-buckets";

export const ANALYTICS_ENV_LINES =
  "SOCKET_ANALYTICS_BUCKETS=true\nCOMPOSE_PROFILES=analytics";

/** What to tell someone whose project cannot use analytics buckets right now. */
export const AnalyticsBucketsUnavailable = ({
  analytics,
}: Pick<BucketFeatures, "analytics">) => {
  if (analytics.state === "default-project-only") {
    return (
      <Admonition
        type="default"
        title="Analytics buckets are not available in this project yet"
        description="For now only the first project of a Socket server (the default project) can have analytics buckets. Projects with their own services cannot switch them on yet. Vector buckets and file buckets work in every project."
      />
    );
  }
  if (analytics.state === "off") {
    return (
      <Card>
        <CardContent className="flex flex-col gap-y-4 p-6">
          <div className="flex flex-col gap-y-1">
            <h3 className="text-foreground">
              Analytics buckets are switched off on this server
            </h3>
            <p className="text-sm text-foreground-light">
              An analytics bucket keeps Apache Iceberg tables: large,
              append-heavy data such as events and logs that tools like
              PyIceberg, Spark and DuckDB read and write. They need two more
              services on the server, which use about 170 MB of memory and a 400
              MB download, so they stay off until you ask for them.
            </p>
          </div>
          <div className="flex flex-col gap-y-2">
            <p className="text-sm text-foreground-light">
              To switch them on, add these two lines to the server's{" "}
              <code>.env</code> file (the Environment tab on Dokploy) and deploy
              again. Nothing else is restarted or changed.
            </p>
            <CodeBlock
              language="bash"
              hideLineNumbers
              className="p-4"
              value={ANALYTICS_ENV_LINES}
            />
            <p className="text-sm text-foreground-lighter">
              If <code>COMPOSE_PROFILES</code> already has a value, add{" "}
              <code>analytics</code> to it after a comma.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }
  return (
    <Admonition
      type="warning"
      title="The storage service could not say whether analytics buckets are on"
      description={
        analytics.message ??
        "It did not answer. Check that the storage service is running."
      }
    />
  );
};

export const SocketAnalyticsBuckets = () => {
  const { ref } = useParams();
  const features = useBucketFeaturesQuery(ref);
  const isOn = features.data?.analytics.state === "on";
  const buckets = useSocketAnalyticsBucketsQuery(ref, isOn);
  const createBucket = useCreateAnalyticsBucket(ref);
  const deleteBucket = useDeleteAnalyticsBucket(ref);

  const [creating, setCreating] = useState(false);
  const [toDelete, setToDelete] = useState<string>();

  const list = buckets.data ?? [];

  return (
    <PageContainer>
      <PageSection>
        <PageSectionContent className="flex flex-col gap-y-6">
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

          {isOn && (
            <Admonition
              type="default"
              title="Preview"
              description="Analytics buckets are new in Socket. Tables are kept in their own volume on this server (socket-analytics), which the dashboard's backups do not include yet: copy that volume yourself if the tables matter."
            />
          )}

          {isOn && buckets.isPending && <GenericSkeletonLoader />}
          {isOn && buckets.isError && (
            <AlertError
              error={buckets.error}
              subject="Failed to load analytics buckets"
            />
          )}

          {isOn && buckets.isSuccess && list.length === 0 && (
            <EmptyStatePresentational
              icon={AnalyticsBucketIcon}
              title="Create an analytics bucket"
              description="Keep Apache Iceberg tables on your own server and work with them from PyIceberg, Spark, DuckDB and other Iceberg tools."
            >
              <Button
                type="primary"
                icon={<Plus size={14} />}
                onClick={() => setCreating(true)}
              >
                New bucket
              </Button>
            </EmptyStatePresentational>
          )}

          {isOn && buckets.isSuccess && list.length > 0 && (
            <div className="flex flex-col gap-y-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm text-foreground-light">
                  {list.length} {list.length === 1 ? "bucket" : "buckets"}
                </p>
                <Button
                  type="primary"
                  icon={<Plus size={14} />}
                  onClick={() => setCreating(true)}
                >
                  New bucket
                </Button>
              </div>
              <Card>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead className="hidden sm:table-cell">
                        Created
                      </TableHead>
                      <TableHead>
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {list.map((bucket) => {
                      const href = `/project/${ref}/storage/analytics/buckets/${encodeURIComponent(bucket.name)}`;
                      return (
                        <TableRow key={bucket.name} className="h-14">
                          <TableCell>
                            <Link
                              href={href}
                              className="flex items-center gap-2 text-foreground hover:underline"
                            >
                              <AnalyticsBucketIcon
                                size={16}
                                className="text-foreground-muted"
                              />
                              <span className="truncate max-w-[40ch]">
                                {bucket.name}
                              </span>
                              <Badge variant="default">Iceberg</Badge>
                            </Link>
                          </TableCell>
                          <TableCell className="hidden sm:table-cell text-foreground-light">
                            {bucket.created_at
                              ? new Date(bucket.created_at).toLocaleString()
                              : ""}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="text"
                                className="px-1.5"
                                aria-label={`Delete bucket ${bucket.name}`}
                                icon={<Trash2 size={14} />}
                                onClick={() => setToDelete(bucket.name)}
                              />
                              <Button asChild type="text" className="px-1.5">
                                <Link
                                  href={href}
                                  aria-label={`Open bucket ${bucket.name}`}
                                >
                                  <ChevronRight size={14} />
                                </Link>
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </Card>
            </div>
          )}
        </PageSectionContent>
      </PageSection>

      <NameDialog
        visible={creating}
        title="New analytics bucket"
        label="Bucket name"
        placeholder="events"
        confirmLabel="Create bucket"
        description="Apps connect to a bucket by this name, as the Iceberg warehouse."
        loading={createBucket.isPending}
        error={createBucket.error?.message}
        onCancel={() => {
          setCreating(false);
          createBucket.reset();
        }}
        onConfirm={(name) =>
          createBucket.mutate(name, {
            onSuccess: () => {
              toast.success(`Created analytics bucket ${name}`);
              setCreating(false);
            },
          })
        }
      />

      <TextConfirmModal
        visible={!!toDelete}
        variant="destructive"
        title={`Delete analytics bucket ${toDelete ?? ""}`}
        loading={deleteBucket.isPending}
        confirmString={toDelete ?? ""}
        confirmPlaceholder="Type the name of the bucket"
        confirmLabel="Delete bucket"
        alert={{
          title: "Every table in this bucket and all of its data are deleted",
          description: "This cannot be undone.",
        }}
        onCancel={() => {
          setToDelete(undefined);
          deleteBucket.reset();
        }}
        onConfirm={() =>
          toDelete &&
          deleteBucket.mutate(toDelete, {
            onSuccess: () => {
              toast.success(`Deleted analytics bucket ${toDelete}`);
              setToDelete(undefined);
            },
            onError: (error) =>
              toast.error(`Could not delete the bucket: ${error.message}`),
          })
        }
      />
    </PageContainer>
  );
};

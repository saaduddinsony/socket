import { useParams } from "common";
import { VectorBucket as VectorBucketIcon } from "icons";
import { ChevronRight, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import {
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "ui";
import { EmptyStatePresentational } from "ui-patterns";
import { Admonition } from "ui-patterns/admonition";
import { PageContainer } from "ui-patterns/PageContainer";
import { PageSection, PageSectionContent } from "ui-patterns/PageSection";
import { GenericSkeletonLoader } from "ui-patterns/ShimmeringLoader";

import { formatSeconds, NameDialog } from "./shared";
import AlertError from "@/components/ui/AlertError";
import { TextConfirmModal } from "@/components/ui/TextConfirmModalWrapper";
import {
  useBucketFeaturesQuery,
  useCreateVectorBucket,
  useDeleteVectorBucket,
  useSocketVectorBucketsQuery,
} from "@/data/storage/socket-buckets";

/** Why vector buckets are not there, in words a person can act on. */
export const VectorBucketsUnavailable = ({ message }: { message?: string }) => (
  <Admonition
    type="default"
    title="Vector buckets are not switched on for this project"
    description={
      message ? (
        <>The storage service answered: {message}</>
      ) : (
        <>
          This project's storage service was started before vector buckets were
          added to Socket. The default project gets them with the next update or
          redeploy. A project with its own services gets them when its services
          are created again.
        </>
      )
    }
  />
);

export const SocketVectorBuckets = () => {
  const { ref } = useParams();
  const features = useBucketFeaturesQuery(ref);
  const isOn = features.data?.vectors.state === "on";
  const buckets = useSocketVectorBucketsQuery(ref, isOn);
  const createBucket = useCreateVectorBucket(ref);
  const deleteBucket = useDeleteVectorBucket(ref);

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
            <VectorBucketsUnavailable message={features.data.vectors.message} />
          )}

          {isOn && buckets.isPending && <GenericSkeletonLoader />}
          {isOn && buckets.isError && (
            <AlertError
              error={buckets.error}
              subject="Failed to load vector buckets"
            />
          )}

          {isOn && buckets.isSuccess && list.length === 0 && (
            <EmptyStatePresentational
              icon={VectorBucketIcon}
              title="Create a vector bucket"
              description="Keep embeddings in your project and search them by similarity. The vectors are stored in this project's own database."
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
                      const name = bucket.vectorBucketName;
                      const href = `/project/${ref}/storage/vectors/buckets/${encodeURIComponent(name)}`;
                      return (
                        <TableRow key={name} className="h-14">
                          <TableCell>
                            <Link
                              href={href}
                              className="flex items-center gap-2 text-foreground hover:underline"
                            >
                              <VectorBucketIcon
                                size={16}
                                className="text-foreground-muted"
                              />
                              <span className="truncate max-w-[40ch]">
                                {name}
                              </span>
                            </Link>
                          </TableCell>
                          <TableCell className="hidden sm:table-cell text-foreground-light">
                            {formatSeconds(bucket.creationTime)}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="text"
                                className="px-1.5"
                                aria-label={`Delete bucket ${name}`}
                                icon={<Trash2 size={14} />}
                                onClick={() => setToDelete(name)}
                              />
                              <Button asChild type="text" className="px-1.5">
                                <Link
                                  href={href}
                                  aria-label={`Open bucket ${name}`}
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
        title="New vector bucket"
        label="Bucket name"
        placeholder="embeddings"
        confirmLabel="Create bucket"
        description="A bucket holds indexes. Each index holds vectors of one size."
        loading={createBucket.isPending}
        error={createBucket.error?.message}
        onCancel={() => {
          setCreating(false);
          createBucket.reset();
        }}
        onConfirm={(name) =>
          createBucket.mutate(name, {
            onSuccess: () => {
              toast.success(`Created vector bucket ${name}`);
              setCreating(false);
            },
          })
        }
      />

      <TextConfirmModal
        visible={!!toDelete}
        variant="destructive"
        title={`Delete vector bucket ${toDelete ?? ""}`}
        loading={deleteBucket.isPending}
        confirmString={toDelete ?? ""}
        confirmPlaceholder="Type the name of the bucket"
        confirmLabel="Delete bucket"
        alert={{
          title:
            "Every index in this bucket and all of its vectors are deleted",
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
              toast.success(`Deleted vector bucket ${toDelete}`);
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

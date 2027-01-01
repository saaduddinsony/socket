import { useParams } from "common";
import { Eye, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "ui";
import { Admonition } from "ui-patterns/admonition";
import { CodeBlock } from "ui-patterns/CodeBlock";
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

import { BackLink, formatSeconds, NAME_PATTERN, NAME_RULE } from "./shared";
import { vectorUsageSnippet } from "./snippets";
import AlertError from "@/components/ui/AlertError";
import {
  useCreateVectorIndex,
  useDeleteVectorIndex,
  useSocketVectorIndexesQuery,
  useSocketVectorRowsQuery,
  type CreateVectorIndexInput,
  type VectorIndex,
} from "@/data/storage/socket-buckets";

const MAX_DIMENSION = 4000;

const CreateIndexDialog = ({
  visible,
  bucket,
  onClose,
}: {
  visible: boolean;
  bucket: string;
  onClose: () => void;
}) => {
  const { ref } = useParams();
  const createIndex = useCreateVectorIndex(ref, bucket);
  const [name, setName] = useState("");
  const [dimension, setDimension] = useState("1536");
  const [metric, setMetric] =
    useState<CreateVectorIndexInput["distanceMetric"]>("cosine");
  const [keys, setKeys] = useState("");

  useEffect(() => {
    if (visible) {
      setName("");
      setDimension("1536");
      setMetric("cosine");
      setKeys("");
      createIndex.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const size = Number(dimension);
  const nameValid = NAME_PATTERN.test(name);
  const sizeValid =
    Number.isInteger(size) && size >= 1 && size <= MAX_DIMENSION;
  const valid = nameValid && sizeValid;

  const submit = () =>
    createIndex.mutate(
      {
        indexName: name,
        dimension: size,
        distanceMetric: metric,
        nonFilterableMetadataKeys: keys
          .split(",")
          .map((key) => key.trim())
          .filter(Boolean),
      },
      {
        onSuccess: () => {
          toast.success(`Created index ${name}`);
          onClose();
        },
      },
    );

  return (
    <Dialog open={visible} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="medium" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>New index</DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !createIndex.isPending) submit();
          }}
        >
          <DialogSection className="flex flex-col gap-y-4">
            <div className="flex flex-col gap-y-2">
              <Label_Shadcn_ htmlFor="vector-index-name">
                Index name
              </Label_Shadcn_>
              <Input_Shadcn_
                id="vector-index-name"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="documents"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {name.length > 0 && !nameValid && (
                <p className="text-xs text-foreground-lighter">
                  Use {NAME_RULE}.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="flex flex-col gap-y-2">
                <Label_Shadcn_ htmlFor="vector-index-dimension">
                  Dimension
                </Label_Shadcn_>
                <Input_Shadcn_
                  id="vector-index-dimension"
                  inputMode="numeric"
                  value={dimension}
                  onChange={(event) => setDimension(event.target.value)}
                />
                <p className="text-xs text-foreground-lighter">
                  {sizeValid
                    ? "How many numbers each vector has. It must match your embedding model."
                    : `A whole number from 1 to ${MAX_DIMENSION}.`}
                </p>
              </div>
              <div className="flex flex-col gap-y-2">
                <Label_Shadcn_ htmlFor="vector-index-metric">
                  Distance
                </Label_Shadcn_>
                <Select_Shadcn_
                  value={metric}
                  onValueChange={(value) =>
                    setMetric(value as CreateVectorIndexInput["distanceMetric"])
                  }
                >
                  <SelectTrigger_Shadcn_ id="vector-index-metric">
                    <SelectValue_Shadcn_ />
                  </SelectTrigger_Shadcn_>
                  <SelectContent_Shadcn_>
                    <SelectItem_Shadcn_ value="cosine">
                      Cosine
                    </SelectItem_Shadcn_>
                    <SelectItem_Shadcn_ value="euclidean">
                      Euclidean
                    </SelectItem_Shadcn_>
                  </SelectContent_Shadcn_>
                </Select_Shadcn_>
                <p className="text-xs text-foreground-lighter">
                  Cosine suits most text embedding models.
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-y-2">
              <Label_Shadcn_ htmlFor="vector-index-keys">
                Metadata that is never filtered on (optional)
              </Label_Shadcn_>
              <Input_Shadcn_
                id="vector-index-keys"
                autoComplete="off"
                spellCheck={false}
                placeholder="raw_text, source_url"
                value={keys}
                onChange={(event) => setKeys(event.target.value)}
              />
              <p className="text-xs text-foreground-lighter">
                Names separated by commas. These are stored and returned, but a
                search cannot filter by them.
              </p>
            </div>
            <p className="text-sm text-foreground-light">
              Dimension, distance and these names cannot be changed after the
              index is created.
            </p>
            {createIndex.error && (
              <Admonition
                type="destructive"
                title={createIndex.error.message}
              />
            )}
          </DialogSection>
          <DialogFooter>
            <Button
              type="default"
              htmlType="button"
              disabled={createIndex.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="primary"
              htmlType="submit"
              loading={createIndex.isPending}
              disabled={!valid}
            >
              Create index
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

const VectorRowsDialog = ({
  bucket,
  index,
  onClose,
}: {
  bucket: string;
  index?: string;
  onClose: () => void;
}) => {
  const { ref } = useParams();
  const rows = useSocketVectorRowsQuery(ref, bucket, index);
  const list = rows.data?.vectors ?? [];

  return (
    <Dialog open={!!index} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="large" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Vectors in {index}</DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        <DialogSection className="flex flex-col gap-y-3 max-h-[60vh] overflow-y-auto">
          {rows.isPending && <GenericSkeletonLoader />}
          {rows.isError && (
            <AlertError error={rows.error} subject="Failed to load vectors" />
          )}
          {rows.isSuccess && list.length === 0 && (
            <p className="text-sm text-foreground-light">
              This index has no vectors yet. Add some from your app with{" "}
              <code>putVectors</code>.
            </p>
          )}
          {rows.isSuccess && list.length > 0 && (
            <>
              <p className="text-sm text-foreground-light">
                {rows.data.nextToken
                  ? `The first ${list.length} vectors, with their metadata.`
                  : `All ${list.length} ${list.length === 1 ? "vector" : "vectors"}, with their metadata.`}
              </p>
              <Card>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Key</TableHead>
                      <TableHead>Metadata</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {list.map((row) => (
                      <TableRow key={row.key}>
                        <TableCell className="font-mono text-xs align-top whitespace-nowrap">
                          {row.key}
                        </TableCell>
                        <TableCell className="font-mono text-xs text-foreground-light break-all">
                          {row.metadata ? JSON.stringify(row.metadata) : ""}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            </>
          )}
        </DialogSection>
      </DialogContent>
    </Dialog>
  );
};

export const SocketVectorBucketDetails = ({ bucket }: { bucket: string }) => {
  const { ref } = useParams();
  const indexes = useSocketVectorIndexesQuery(ref, bucket);
  const deleteIndex = useDeleteVectorIndex(ref, bucket);

  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<string>();
  const [toDelete, setToDelete] = useState<string>();

  const list: VectorIndex[] = indexes.data ?? [];
  const example = list[0];

  return (
    <PageContainer>
      <PageSection>
        <PageSectionContent className="flex flex-col gap-y-4">
          <BackLink href={`/project/${ref}/storage/vectors`}>
            All vector buckets
          </BackLink>
        </PageSectionContent>
      </PageSection>

      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Indexes</PageSectionTitle>
            <PageSectionDescription>
              An index holds vectors of one size and answers similarity
              searches.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent className="flex flex-col gap-y-4">
          {indexes.isPending && <GenericSkeletonLoader />}
          {indexes.isError && (
            <AlertError
              error={indexes.error}
              subject="Failed to load indexes"
            />
          )}
          {indexes.isSuccess && (
            <>
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm text-foreground-light">
                  {list.length === 0
                    ? "No indexes yet"
                    : `${list.length} ${list.length === 1 ? "index" : "indexes"}`}
                </p>
                <Button
                  type="primary"
                  icon={<Plus size={14} />}
                  onClick={() => setCreating(true)}
                >
                  New index
                </Button>
              </div>
              {list.length > 0 && (
                <Card>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Name</TableHead>
                        <TableHead>Dimension</TableHead>
                        <TableHead className="hidden sm:table-cell">
                          Distance
                        </TableHead>
                        <TableHead className="hidden md:table-cell">
                          Created
                        </TableHead>
                        <TableHead>
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {list.map((index) => (
                        <TableRow key={index.indexName} className="h-14">
                          <TableCell className="font-medium">
                            {index.indexName}
                          </TableCell>
                          <TableCell>{index.dimension ?? ""}</TableCell>
                          <TableCell className="hidden sm:table-cell">
                            {index.distanceMetric && (
                              <Badge variant="default">
                                {index.distanceMetric}
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="hidden md:table-cell text-foreground-light">
                            {formatSeconds(index.creationTime)}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="default"
                                icon={<Eye size={14} />}
                                onClick={() => setViewing(index.indexName)}
                              >
                                <span className="hidden sm:inline">
                                  View vectors
                                </span>
                                <span className="sm:hidden">View</span>
                              </Button>
                              <Button
                                type="text"
                                className="px-1.5"
                                aria-label={`Delete index ${index.indexName}`}
                                icon={<Trash2 size={14} />}
                                onClick={() => setToDelete(index.indexName)}
                              />
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </Card>
              )}
            </>
          )}
        </PageSectionContent>
      </PageSection>

      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Use it from your app</PageSectionTitle>
            <PageSectionDescription>
              Vector buckets answer the service key only, so call them from your
              server, never from a browser or a phone app.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent>
          <CodeBlock
            language="js"
            hideLineNumbers
            className="p-4"
            value={vectorUsageSnippet({
              bucket,
              index: example?.indexName,
              dimension: example?.dimension,
            })}
          />
        </PageSectionContent>
      </PageSection>

      <CreateIndexDialog
        visible={creating}
        bucket={bucket}
        onClose={() => setCreating(false)}
      />
      <VectorRowsDialog
        bucket={bucket}
        index={viewing}
        onClose={() => setViewing(undefined)}
      />

      <ConfirmationModal
        visible={!!toDelete}
        variant="destructive"
        title={`Delete index ${toDelete ?? ""}`}
        confirmLabel="Delete index"
        confirmLabelLoading="Deleting"
        loading={deleteIndex.isPending}
        alert={{
          title: "All vectors in this index are deleted",
          description: "This cannot be undone.",
        }}
        onCancel={() => setToDelete(undefined)}
        onConfirm={() =>
          toDelete &&
          deleteIndex.mutate(toDelete, {
            onSuccess: () => {
              toast.success(`Deleted index ${toDelete}`);
              setToDelete(undefined);
            },
            onError: (error) =>
              toast.error(`Could not delete the index: ${error.message}`),
          })
        }
      />
    </PageContainer>
  );
};

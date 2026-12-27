import { useParams } from 'common'
import { Columns3, MoreVertical, Trash2 } from 'lucide-react'
import { useState } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetSection,
  SheetTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { TimestampInfo } from 'ui-patterns'
import { CodeBlock } from 'ui-patterns/CodeBlock'
import { ShimmeringLoader } from 'ui-patterns/ShimmeringLoader'

import { readExample } from './connectExamples'
import {
  useIcebergNamespaceTableQuery,
  type IcebergTable,
} from '@/data/storage/iceberg-namespace-table-query'
import { formatBytes } from '@/lib/helpers'

interface AnalyticsTableRowProps {
  bucket: string
  namespace: string
  name: string
  onDelete: () => void
}

export const AnalyticsTableRow = ({
  bucket,
  namespace,
  name,
  onDelete,
}: AnalyticsTableRowProps) => {
  const { ref: projectRef } = useParams()
  const [showDetails, setShowDetails] = useState(false)

  const {
    data: table,
    error,
    isPending,
  } = useIcebergNamespaceTableQuery({ projectRef, warehouse: bucket, namespace, table: name })

  return (
    <TableRow>
      <TableCell className="max-w-[320px]">
        <p className="truncate" title={name}>
          {name}
        </p>
      </TableCell>
      {isPending ? (
        <TableCell colSpan={4}>
          <ShimmeringLoader className="w-full max-w-64" />
        </TableCell>
      ) : error ? (
        <TableCell colSpan={4} className="text-foreground-light">
          Could not read this table: {error.message}
        </TableCell>
      ) : (
        <>
          <TableCell className="text-foreground-light tabular-nums">
            {table.columns.length}
          </TableCell>
          <TableCell className="text-foreground-light tabular-nums">
            {table.rows === null ? 'Not recorded' : table.rows.toLocaleString()}
          </TableCell>
          <TableCell className="text-foreground-light tabular-nums whitespace-nowrap">
            {table.sizeBytes === null ? 'Not recorded' : formatBytes(table.sizeBytes)}
          </TableCell>
          <TableCell className="whitespace-nowrap">
            <TimestampInfo
              utcTimestamp={table.updatedAt}
              className="text-sm text-foreground-light"
            />
          </TableCell>
        </>
      )}
      <TableCell>
        <div className="flex justify-end gap-2">
          <Button
            type="default"
            icon={<Columns3 size={12} className="text-foreground-lighter" />}
            disabled={!table}
            onClick={() => setShowDetails(true)}
          >
            View columns
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="default"
                className="w-7"
                icon={<MoreVertical />}
                aria-label={`More for ${name}`}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="end" className="w-40">
              <DropdownMenuItem className="flex items-center space-x-2" onClick={onDelete}>
                <Trash2 size={12} className="text-foreground-lighter" />
                <p>Delete table</p>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {!!table && (
          <TableDetailsSheet
            open={showDetails}
            onOpenChange={setShowDetails}
            namespace={namespace}
            table={table}
          />
        )}
      </TableCell>
    </TableRow>
  )
}

const TableDetailsSheet = ({
  open,
  onOpenChange,
  namespace,
  table,
}: {
  open: boolean
  onOpenChange: (value: boolean) => void
  namespace: string
  table: IcebergTable
}) => (
  <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent size="lg" className="flex flex-col gap-0">
      <SheetHeader>
        <SheetTitle>
          {namespace}.{table.name}
        </SheetTitle>
        <SheetDescription>
          {table.partitionedBy.length > 0
            ? `Partitioned by ${table.partitionedBy.join(', ')}.`
            : 'Not partitioned.'}{' '}
          {table.versions === 1
            ? 'It has 1 saved version.'
            : `It has ${table.versions.toLocaleString()} saved versions.`}
        </SheetDescription>
      </SheetHeader>
      <SheetSection className="flex flex-col gap-6 overflow-auto flex-grow">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Column</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Can be empty</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {table.columns.map((column) => (
              <TableRow key={column.name}>
                <TableCell>{column.name}</TableCell>
                <TableCell className="font-mono text-xs text-foreground-light">
                  {column.type}
                </TableCell>
                <TableCell className="text-foreground-light">
                  {column.required ? 'No' : 'Yes'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <section className="flex flex-col gap-2">
          <h3 className="text-sm text-foreground">Read this table in Python</h3>
          <p className="text-sm text-foreground-lighter">
            After the lines under “Connect” on the bucket’s page.
          </p>
          <CodeBlock
            hideLineNumbers
            wrapperClassName="[&_pre]:px-4 [&_pre]:py-3"
            className="[&_code]:text-foreground"
            language="python"
            value={readExample(`${namespace}.${table.name}`)}
          />
        </section>
      </SheetSection>
    </SheetContent>
  </Sheet>
)

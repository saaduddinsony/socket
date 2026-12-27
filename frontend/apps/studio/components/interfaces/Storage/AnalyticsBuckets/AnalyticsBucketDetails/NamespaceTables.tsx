import { useParams } from 'common'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { AnalyticsTableRow } from './TableRow'
import AlertError from '@/components/ui/AlertError'
import { useIcebergNamespaceDeleteMutation } from '@/data/storage/iceberg-namespace-delete-mutation'
import { useIcebergNamespaceTableDeleteMutation } from '@/data/storage/iceberg-namespace-table-delete-mutation'
import { useIcebergNamespaceTablesQuery } from '@/data/storage/iceberg-namespace-tables-query'

interface NamespaceTablesProps {
  bucket: string
  namespace: string
}

export const NamespaceTables = ({ bucket, namespace }: NamespaceTablesProps) => {
  const { ref: projectRef } = useParams()
  const [tableToDelete, setTableToDelete] = useState<string>()

  const {
    data: tables = [],
    error,
    isPending,
    isError,
  } = useIcebergNamespaceTablesQuery({ projectRef, warehouse: bucket, namespace })

  const { mutate: deleteNamespace, isPending: isDeletingNamespace } =
    useIcebergNamespaceDeleteMutation({
      onSuccess: () => {
        toast.success(`Deleted namespace “${namespace}”`)
      },
    })
  const { mutate: deleteTable, isPending: isDeletingTable } =
    useIcebergNamespaceTableDeleteMutation({
      onSuccess: () => {
        toast.success(`Deleted table “${tableToDelete}”`)
        setTableToDelete(undefined)
      },
    })

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle className="normal-case font-sans text-sm truncate">{namespace}</CardTitle>
        {!isPending && !isError && tables.length === 0 && (
          <Button
            type="default"
            icon={<Trash2 size={12} />}
            loading={isDeletingNamespace}
            onClick={() => deleteNamespace({ projectRef, warehouse: bucket, namespace })}
          >
            Delete namespace
          </Button>
        )}
      </CardHeader>

      {isPending ? (
        <GenericSkeletonLoader className="p-4" />
      ) : isError ? (
        <AlertError
          className="border-0 rounded-none"
          error={error}
          subject="Failed to retrieve the tables"
        />
      ) : tables.length === 0 ? (
        <p className="px-4 py-3 text-sm text-foreground-lighter">No tables in this namespace yet</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Table</TableHead>
              <TableHead>Columns</TableHead>
              <TableHead>Rows</TableHead>
              <TableHead>Size</TableHead>
              <TableHead>Last change</TableHead>
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tables.map((name) => (
              <AnalyticsTableRow
                key={name}
                bucket={bucket}
                namespace={namespace}
                name={name}
                onDelete={() => setTableToDelete(name)}
              />
            ))}
          </TableBody>
        </Table>
      )}

      <ConfirmationModal
        visible={tableToDelete !== undefined}
        size="small"
        variant="destructive"
        title={`Delete table “${tableToDelete}”`}
        confirmLabel="Delete table"
        confirmLabelLoading="Deleting table"
        loading={isDeletingTable}
        onCancel={() => setTableToDelete(undefined)}
        onConfirm={() =>
          deleteTable({ projectRef, warehouse: bucket, namespace, table: tableToDelete! })
        }
      >
        <p className="text-sm">
          The table and every row in it will be deleted. This action cannot be undone. Only a
          backup of the project made before now still has it.
        </p>
      </ConfirmationModal>
    </Card>
  )
}

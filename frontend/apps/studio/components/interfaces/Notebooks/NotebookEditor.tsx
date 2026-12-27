import { Copy, Download, MoreVertical, Play, Plus, Sparkles, Square, Trash2 } from 'lucide-react'
import { useRouter } from 'next/router'
import { Fragment, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Label_Shadcn_,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'
import { PageContainer } from 'ui-patterns/PageContainer'

import { AskPanel } from './AskPanel'
import { MarkdownCellView } from './MarkdownCellView'
import { copyCell, insertCells, moveCell, patchCell } from './Notebook.utils'
import { downloadNotebook } from './Notebooks.download'
import { SqlCellView } from './SqlCellView'
import { useNotebookEditor } from './useNotebookEditor'
import { checkDestructiveQuery } from '@/components/interfaces/SQLEditor/SQLEditor.utils'
import { InlineLink } from '@/components/ui/InlineLink'
import {
  useCreateNotebookMutation,
  useDeleteNotebookMutation,
} from '@/data/notebooks/notebooks-query'
import {
  MAX_CELLS,
  newCellId,
  newMarkdownCell,
  newSqlCell,
  type Notebook,
  type NotebookCell,
} from '@/lib/notebooks/notebook'

interface NotebookEditorProps {
  projectRef: string
  notebook: Notebook
}

const SAVE_LABELS = {
  saved: 'Saved',
  unsaved: 'Saving soon',
  saving: 'Saving',
  error: 'Not saved',
  conflict: 'Not saved',
}

export const NotebookEditor = ({ projectRef, notebook }: NotebookEditorProps) => {
  const router = useRouter()
  const editor = useNotebookEditor(projectRef, notebook)
  const { cells, name, description, setCells, allowChanges } = editor

  // The cell that was just added opens ready to type in
  const [newCell, setNewCell] = useState<string>()
  /** Where the answer of the Ask panel goes: a cell to replace, or the end of the notebook */
  const [asking, setAsking] = useState<{ cellId?: string }>()
  const [confirmRun, setConfirmRun] = useState<{ run: () => void; many: boolean }>()
  const [isDeleting, setIsDeleting] = useState(false)

  const { mutate: create, isPending: isCopying } = useCreateNotebookMutation(projectRef)
  const { mutate: remove, isPending: isRemoving } = useDeleteNotebookMutation(projectRef)

  const isFull = cells.length >= MAX_CELLS
  const hasQueries = cells.some((cell) => cell.type === 'sql' && cell.source.trim())
  const askTarget = asking?.cellId ? cells.find((cell) => cell.id === asking.cellId) : undefined

  const add = (index: number, cell: NotebookCell) => {
    setNewCell(cell.id)
    setCells((current) => insertCells(current, index, [cell]))
  }

  const removeCell = (cell: NotebookCell, index: number) => {
    editor.clearRun(cell.id)
    setCells((current) => current.filter((one) => one.id !== cell.id))
    toast('Cell deleted', {
      action: {
        label: 'Undo',
        onClick: () => setCells((current) => insertCells(current, index - 1, [cell])),
      },
    })
  }

  /** Asks first when a query would delete something and is allowed to */
  const guarded = (queries: string[], run: () => void) => {
    if (allowChanges && queries.some(checkDestructiveQuery)) {
      setConfirmRun({ run, many: queries.length > 1 })
    } else run()
  }

  const acceptAnswer = (answer: NotebookCell[]) => {
    if (!askTarget) {
      return setCells((current) =>
        [...current, ...answer.map((cell) => ({ ...cell, id: newCellId() }))].slice(0, MAX_CELLS)
      )
    }
    const [next] = answer
    editor.clearRun(askTarget.id)
    setCells((current) =>
      current.map((cell) => (cell.id === askTarget.id ? { ...next, id: askTarget.id } : cell))
    )
  }

  const file = { name: name.trim() || notebook.name, description, cells }

  return (
    <PageContainer size="default" className="py-8">
      <InlineLink
        href={`/project/${projectRef}/notebooks`}
        className="text-sm text-foreground-lighter no-underline hover:text-foreground"
      >
        Notebooks
      </InlineLink>

      <div className="mt-2 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <input
            value={name}
            onChange={(event) => editor.setName(event.target.value)}
            maxLength={120}
            placeholder={notebook.name}
            aria-label="Name of the notebook"
            className="w-full truncate border-none bg-transparent p-0 text-2xl text-foreground outline-none placeholder:text-foreground-muted focus:ring-0"
          />
          <input
            value={description}
            onChange={(event) => editor.setDescription(event.target.value)}
            maxLength={500}
            placeholder="Add a description"
            aria-label="Description of the notebook"
            className="mt-1 w-full truncate border-none bg-transparent p-0 text-sm text-foreground-light outline-none placeholder:text-foreground-lighter focus:ring-0"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            role="status"
            className="px-1 text-xs text-foreground-lighter"
            data-testid="notebook-save-status"
          >
            {SAVE_LABELS[editor.saveStatus]}
          </span>
          <Button type="default" icon={<Sparkles />} onClick={() => setAsking({})}>
            Ask
          </Button>
          {editor.isRunningAll ? (
            <Button type="default" icon={<Square />} onClick={editor.stop}>
              Stop
            </Button>
          ) : (
            <Button
              type="primary"
              icon={<Play />}
              disabled={!hasQueries}
              onClick={() =>
                guarded(
                  cells.flatMap((cell) => (cell.type === 'sql' ? [cell.source] : [])),
                  editor.runAll
                )
              }
            >
              Run all
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="default"
                className="px-1.5"
                icon={<MoreVertical />}
                aria-label="More for this notebook"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem className="gap-x-2" onSelect={() => downloadNotebook(file)}>
                <Download size={14} />
                Download as a file
              </DropdownMenuItem>
              <DropdownMenuItem
                className="gap-x-2"
                disabled={isCopying}
                onSelect={() =>
                  create(
                    { ...file, name: `${file.name.slice(0, 113)} (copy)` },
                    {
                      onSuccess: (copy) =>
                        router.push(`/project/${projectRef}/notebooks/${copy.id}`),
                      onError: (error) => toast.error(error.message),
                    }
                  )
                }
              >
                <Copy size={14} />
                Duplicate
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="gap-x-2" onSelect={() => setIsDeleting(true)}>
                <Trash2 size={14} />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="mt-5 flex items-center gap-3">
        <Switch
          id="notebook-allow-changes"
          checked={allowChanges}
          onCheckedChange={editor.setAllowChanges}
        />
        <Label_Shadcn_
          htmlFor="notebook-allow-changes"
          className="text-sm font-normal text-foreground-light"
        >
          {allowChanges
            ? 'Changes are allowed: queries here can change and delete data'
            : 'Allow changes. While this is off, queries here can only read'}
        </Label_Shadcn_>
      </div>

      {editor.saveStatus === 'error' && (
        <Admonition
          type="warning"
          className="mt-5"
          title="Your last changes are not saved yet"
          description={editor.saveError}
        >
          <Button type="default" className="mt-3" onClick={() => editor.save()}>
            Try again
          </Button>
        </Admonition>
      )}
      {editor.saveStatus === 'conflict' && (
        <Admonition
          type="warning"
          className="mt-5"
          title="This notebook was changed somewhere else"
          description="Another tab or person saved it after you opened it. Which copy should stay?"
        >
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="default"
              onClick={() => editor.keepMine().catch((error: Error) => toast.error(error.message))}
            >
              Keep this copy
            </Button>
            <Button type="default" onClick={editor.takeTheirs}>
              Open the other copy
            </Button>
          </div>
        </Admonition>
      )}

      <div className="mt-5">
        {cells.map((cell, index) => {
          const actions = {
            onMoveUp: index > 0 ? () => setCells((all) => moveCell(all, cell.id, -1)) : undefined,
            onMoveDown:
              index < cells.length - 1
                ? () => setCells((all) => moveCell(all, cell.id, 1))
                : undefined,
            onDuplicate: () => add(index, copyCell(cell)),
            onDelete: () => removeCell(cell, index),
            onAsk: () => setAsking({ cellId: cell.id }),
          }
          const onChange = (patch: Parameters<typeof patchCell>[2]) =>
            setCells((all) => patchCell(all, cell.id, patch))
          return (
            <Fragment key={cell.id}>
              {cell.type === 'sql' ? (
                <SqlCellView
                  cell={cell}
                  run={editor.runs[cell.id]}
                  allowChanges={allowChanges}
                  autoFocus={newCell === cell.id}
                  actions={actions}
                  onChange={onChange}
                  onRun={(sql) =>
                    guarded([sql ?? cell.source], () => void editor.runCell(cell.id, sql))
                  }
                  onStop={() => (editor.isRunningAll ? editor.stop() : editor.clearRun(cell.id))}
                />
              ) : (
                <MarkdownCellView
                  cell={cell}
                  autoFocus={newCell === cell.id}
                  actions={actions}
                  onChange={onChange}
                />
              )}
              <AddCell
                disabled={isFull}
                quiet={index < cells.length - 1}
                onAddQuery={() => add(index, newSqlCell())}
                onAddNote={() => add(index, newMarkdownCell())}
              />
            </Fragment>
          )
        })}
        {cells.length === 0 && (
          <div className="rounded-2xl border border-dashed px-6 py-10 text-center">
            <p className="text-sm text-foreground">This notebook is empty</p>
            <p className="mt-1 text-sm text-foreground-lighter">
              Queries show a table or a chart. Notes say what you are looking at.
            </p>
            <div className="mt-2">
              <AddCell
                onAddQuery={() => add(-1, newSqlCell())}
                onAddNote={() => add(-1, newMarkdownCell())}
              />
            </div>
          </div>
        )}
      </div>

      {cells.length > 0 && (
        <p className="mt-2 text-center text-xs text-foreground-lighter">
          Results are not saved. Run the notebook again to see today's data.
        </p>
      )}

      <AskPanel
        projectRef={projectRef}
        open={!!asking}
        cells={cells}
        target={askTarget}
        onClose={() => setAsking(undefined)}
        onAccept={acceptAnswer}
      />

      <ConfirmationModal
        visible={!!confirmRun}
        title={confirmRun?.many ? 'Run queries that delete something?' : 'Run this query?'}
        description={
          confirmRun?.many
            ? 'At least one query in this notebook drops, deletes or empties something. That cannot be undone here.'
            : 'It drops, deletes or empties something. That cannot be undone here.'
        }
        variant="destructive"
        confirmLabel="Run"
        onCancel={() => setConfirmRun(undefined)}
        onConfirm={() => {
          confirmRun?.run()
          setConfirmRun(undefined)
        }}
      />
      <ConfirmationModal
        visible={isDeleting}
        title={`Delete “${file.name}”?`}
        description="Its queries and notes are gone after this. Download it first if you may need them."
        variant="destructive"
        confirmLabel="Delete"
        loading={isRemoving}
        onCancel={() => setIsDeleting(false)}
        onConfirm={() => {
          editor.discard()
          remove(notebook.id, {
            onSuccess: () => router.push(`/project/${projectRef}/notebooks`),
            onError: (error) => toast.error(error.message),
          })
        }}
      />
    </PageContainer>
  )
}

const AddCell = ({
  disabled = false,
  quiet = false,
  onAddQuery,
  onAddNote,
}: {
  disabled?: boolean
  /** Between two cells: faint until pointed at or reached with the keyboard */
  quiet?: boolean
  onAddQuery: () => void
  onAddNote: () => void
}) => (
  <div
    className={
      quiet
        ? 'flex h-9 items-center justify-center gap-2 opacity-40 transition-opacity focus-within:opacity-100 hover:opacity-100'
        : 'flex items-center justify-center gap-2 py-4'
    }
  >
    <Button
      type={quiet ? 'text' : 'default'}
      size="tiny"
      icon={<Plus />}
      disabled={disabled}
      onClick={onAddQuery}
    >
      Query
    </Button>
    <Button
      type={quiet ? 'text' : 'default'}
      size="tiny"
      icon={<Plus />}
      disabled={disabled}
      onClick={onAddNote}
    >
      Note
    </Button>
  </div>
)

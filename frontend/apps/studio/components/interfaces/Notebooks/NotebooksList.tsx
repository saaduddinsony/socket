import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import { NotebookPen, Plus, Upload } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useRef, useState, type ChangeEvent } from 'react'
import { toast } from 'sonner'
import { Button, Card, Input_Shadcn_ } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'
import { PageContainer } from 'ui-patterns/PageContainer'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import {
  useCreateNotebookMutation,
  useNotebooksQuery,
  type NotebookDraft,
} from '@/data/notebooks/notebooks-query'
import { newSqlCell, notebookFromFile } from '@/lib/notebooks/notebook'

dayjs.extend(relativeTime)

export const NotebooksList = ({ projectRef }: { projectRef: string }) => {
  const router = useRouter()
  const fileInput = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState('')
  const { data: notebooks, error, isPending, refetch } = useNotebooksQuery(projectRef)
  const { mutate: create, isPending: isCreating } = useCreateNotebookMutation(projectRef)

  const open = (draft: NotebookDraft) =>
    create(draft, {
      onSuccess: ({ id }) => router.push(`/project/${projectRef}/notebooks/${id}`),
      onError: (cause) => toast.error(cause.message),
    })
  const openNew = () => open({ name: 'Untitled notebook', cells: [newSqlCell()] })

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      open(notebookFromFile(await file.text(), file.name))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'This file could not be read')
    }
  }

  const words = search.trim().toLowerCase()
  const shown = (notebooks ?? []).filter((notebook) =>
    `${notebook.name} ${notebook.description}`.toLowerCase().includes(words)
  )

  const buttons = (
    <div className="flex items-center gap-2">
      <Button
        type="default"
        icon={<Upload />}
        disabled={isCreating}
        onClick={() => fileInput.current?.click()}
      >
        Import a file
      </Button>
      <Button type="primary" icon={<Plus />} loading={isCreating} onClick={openNew}>
        New notebook
      </Button>
    </div>
  )

  return (
    <PageContainer size="default" className="py-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl text-foreground">Notebooks</h1>
          <p className="mt-1 text-sm text-foreground-light">
            Queries, charts and notes on one page, ready to run again on today's data.
          </p>
        </div>
        {!!notebooks?.length && buttons}
      </div>
      <input
        ref={fileInput}
        type="file"
        accept=".md,.markdown,.sql,.txt"
        className="hidden"
        aria-label="Notebook file"
        onChange={onFile}
      />

      <div className="mt-6">
        {isPending && <GenericSkeletonLoader />}
        {error && (
          <Admonition
            type="warning"
            title="The notebooks could not be read"
            description={error.message}
          >
            <Button type="default" className="mt-3" onClick={() => refetch()}>
              Try again
            </Button>
          </Admonition>
        )}
        {notebooks?.length === 0 && (
          <EmptyStatePresentational
            icon={NotebookPen}
            title="No notebooks yet"
            description="Keep the queries you come back to, with a note on why. Start an empty one, or import a Markdown or SQL file."
          >
            {buttons}
          </EmptyStatePresentational>
        )}
        {!!notebooks?.length && (
          <>
            {notebooks.length > 5 && (
              <Input_Shadcn_
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search notebooks"
                aria-label="Search notebooks"
                className="mb-4 max-w-xs"
              />
            )}
            <Card>
              <ul className="divide-y">
                {shown.map((notebook) => (
                  <li key={notebook.id}>
                    <Link
                      href={`/project/${projectRef}/notebooks/${notebook.id}`}
                      className="flex items-center justify-between gap-6 px-5 py-4 transition-colors hover:bg-surface-200"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm text-foreground">
                          {notebook.name}
                        </span>
                        {notebook.description && (
                          <span className="block truncate text-sm text-foreground-lighter">
                            {notebook.description}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 text-right text-xs text-foreground-lighter">
                        {notebook.cell_count} {notebook.cell_count === 1 ? 'cell' : 'cells'}
                        <br />
                        <time dateTime={notebook.updated_at}>
                          {dayjs(notebook.updated_at).fromNow()}
                        </time>
                      </span>
                    </Link>
                  </li>
                ))}
                {shown.length === 0 && (
                  <li className="px-5 py-4 text-sm text-foreground-lighter">
                    No notebook matches “{search.trim()}”
                  </li>
                )}
              </ul>
            </Card>
          </>
        )}
      </div>
    </PageContainer>
  )
}

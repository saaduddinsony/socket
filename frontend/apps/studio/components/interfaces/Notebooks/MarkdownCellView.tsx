import { Check, Pencil } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, cn } from 'ui'

import { CellFrame, type CellActions } from './CellFrame'
import { Markdown } from '@/components/interfaces/Markdown'
import type { MarkdownCell } from '@/lib/notebooks/notebook'

interface MarkdownCellViewProps {
  cell: MarkdownCell
  autoFocus: boolean
  actions: CellActions
  onChange: (patch: { source: string }) => void
}

export const MarkdownCellView = ({ cell, autoFocus, actions, onChange }: MarkdownCellViewProps) => {
  const [isEditing, setIsEditing] = useState(autoFocus)
  const field = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!isEditing || !field.current) return
    field.current.focus()
    field.current.selectionStart = field.current.value.length
  }, [isEditing])

  // As tall as its text, so that a note has no scrollbar of its own
  useEffect(() => {
    if (!field.current) return
    field.current.style.height = 'auto'
    field.current.style.height = `${field.current.scrollHeight}px`
  }, [isEditing, cell.source])

  return (
    <CellFrame
      label="Note"
      actions={actions}
      header={<p className="flex-1 text-sm text-foreground-lighter">Note</p>}
      controls={
        <Button
          type="default"
          size="tiny"
          icon={isEditing ? <Check /> : <Pencil />}
          onClick={() => setIsEditing((editing) => !editing)}
        >
          {isEditing ? 'Done' : 'Edit'}
        </Button>
      }
    >
      {isEditing ? (
        <textarea
          ref={field}
          value={cell.source}
          onChange={(event) => onChange({ source: event.target.value })}
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' ||
              (event.key === 'Enter' && (event.metaKey || event.ctrlKey))
            ) {
              event.preventDefault()
              setIsEditing(false)
            }
          }}
          rows={3}
          aria-label="Text of this note, in Markdown"
          placeholder="What does this show, and why? Markdown works here."
          className="block w-full resize-none border-none bg-transparent px-4 py-3 text-sm text-foreground outline-none placeholder:text-foreground-lighter focus:ring-0"
        />
      ) : (
        <div className={cn('px-4 py-3')} onDoubleClick={() => setIsEditing(true)}>
          {cell.source.trim() ? (
            <Markdown
              content={cell.source}
              className="prose-sm max-w-none break-words text-sm text-foreground [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_pre]:overflow-x-auto"
            />
          ) : (
            <p className="text-sm text-foreground-lighter">This note is empty</p>
          )}
        </div>
      )}
    </CellFrame>
  )
}

import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import {
  Badge,
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetSection,
  SheetTitle,
  TextArea_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import { Markdown } from '@/components/interfaces/Markdown'
import {
  useNotebookAskAvailableQuery,
  useNotebookAskMutation,
} from '@/data/notebooks/notebooks-query'
import { IS_PHP_EDITION } from '@/lib/edition'
import type { NotebookCell } from '@/lib/notebooks/notebook'

interface AskPanelProps {
  projectRef: string
  open: boolean
  cells: NotebookCell[]
  /** The one cell to change. Without it, the answer is new cells. */
  target?: NotebookCell
  onClose: () => void
  onAccept: (cells: NotebookCell[]) => void
}

export const AskPanel = ({ projectRef, open, cells, target, onClose, onAccept }: AskPanelProps) => {
  const [question, setQuestion] = useState('')
  const { data: status, error: statusError } = useNotebookAskAvailableQuery(projectRef, open)
  const { mutate: ask, data: answer, error, isPending, reset } = useNotebookAskMutation(projectRef)

  const close = () => {
    onClose()
    setQuestion('')
    reset()
  }
  const send = () => {
    if (question.trim() && !isPending) ask({ question, cells, cellId: target?.id })
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent
        size="default"
        className="flex w-full flex-col gap-0 md:w-1/2"
        aria-describedby={undefined}
      >
        <SheetHeader>
          <SheetTitle>{target ? 'Ask for a change' : 'Ask about your data'}</SheetTitle>
          <SheetDescription>
            {target
              ? 'Say what should be different. You see the new version before it replaces this cell.'
              : 'Ask in plain words. You see the queries before they go into the notebook.'}
          </SheetDescription>
        </SheetHeader>

        <SheetSection className="flex-1 space-y-4 overflow-y-auto py-5">
          {statusError && (
            <Admonition
              type="warning"
              title="This panel could not start"
              description={statusError.message}
            />
          )}
          {status && !status.available && (
            <Admonition
              type="note"
              title={IS_PHP_EDITION ? 'This project has no AI key yet' : 'This server has no AI key yet'}
              description={`${
                IS_PHP_EDITION
                  ? 'Add the key of an AI provider in Settings, LLM Provider Keys.'
                  : 'Set OPENAI_API_KEY in the settings of your Socket install and start it again.'
              } Everything else in notebooks works without it.`}
            />
          )}
          {status?.available && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault()
                send()
              }}
            >
              <TextArea_Shadcn_
                autoFocus
                rows={3}
                maxLength={2000}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault()
                    send()
                  }
                }}
                aria-label="Your question"
                placeholder={
                  target ? 'Split it by country' : 'How many people signed up each week this year?'
                }
              />
              <div className="flex items-start justify-between gap-4">
                <p className="text-xs text-foreground-lighter">
                  Sent to {IS_PHP_EDITION ? 'your AI provider' : 'OpenAI'} with your key: the question, this notebook, and the names of your
                  tables and columns. Never rows.
                </p>
                <Button
                  htmlType="submit"
                  type="primary"
                  className="shrink-0"
                  icon={<Sparkles />}
                  loading={isPending}
                  disabled={!question.trim()}
                >
                  Ask
                </Button>
              </div>
            </form>
          )}
          {error && (
            <Admonition type="warning" title="No answer this time" description={error.message} />
          )}
          {answer && !isPending && (
            <div className="space-y-3">
              {answer.cells.map((cell) => (
                <div key={cell.id} className="overflow-hidden rounded-xl border">
                  <div className="flex items-center gap-2 border-b px-3 py-2 text-sm">
                    <span className="truncate">
                      {cell.type === 'sql' ? cell.title || 'Query' : 'Note'}
                    </span>
                    {cell.type === 'sql' && cell.view === 'chart' && <Badge>Chart</Badge>}
                  </div>
                  {cell.type === 'sql' ? (
                    <CodeBlock
                      language="sql"
                      value={cell.source}
                      className="border-none"
                      hideLineNumbers
                    />
                  ) : (
                    <Markdown content={cell.source} className="p-3 text-sm" />
                  )}
                </div>
              ))}
              <p className="text-xs text-foreground-lighter">
                Read the SQL before you run it. The answer can be wrong.
              </p>
            </div>
          )}
        </SheetSection>

        {answer && !isPending && (
          <div className="flex justify-end gap-2 border-t px-5 py-4">
            <Button type="default" onClick={() => reset()}>
              Discard
            </Button>
            <Button
              type="primary"
              onClick={() => {
                onAccept(answer.cells)
                close()
              }}
            >
              {target ? 'Replace the cell' : 'Add to notebook'}
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

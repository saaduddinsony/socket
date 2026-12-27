import { ArrowDown, ArrowUp, Copy, MoreVertical, Sparkles, Trash2 } from 'lucide-react'
import type { ReactNode } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'ui'

export interface CellActions {
  onMoveUp?: () => void
  onMoveDown?: () => void
  onDuplicate: () => void
  onDelete: () => void
  onAsk: () => void
}

interface CellFrameProps {
  label: string
  header: ReactNode
  controls?: ReactNode
  actions: CellActions
  children: ReactNode
}

/** The box around a cell: its name, its buttons, and what every cell can do. */
export const CellFrame = ({ label, header, controls, actions, children }: CellFrameProps) => (
  <section
    aria-label={label}
    className="overflow-hidden rounded-2xl border bg-surface-100 focus-within:border-strong"
  >
    <div className="flex items-center gap-2 border-b px-4 py-2">
      {header}
      <div className="flex shrink-0 items-center gap-1.5">
        {controls}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="text"
              size="tiny"
              className="px-1"
              icon={<MoreVertical />}
              aria-label={`More for ${label}`}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem className="gap-x-2" onSelect={actions.onAsk}>
              <Sparkles size={14} />
              Ask for a change
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="gap-x-2"
              disabled={!actions.onMoveUp}
              onSelect={actions.onMoveUp}
            >
              <ArrowUp size={14} />
              Move up
            </DropdownMenuItem>
            <DropdownMenuItem
              className="gap-x-2"
              disabled={!actions.onMoveDown}
              onSelect={actions.onMoveDown}
            >
              <ArrowDown size={14} />
              Move down
            </DropdownMenuItem>
            <DropdownMenuItem className="gap-x-2" onSelect={actions.onDuplicate}>
              <Copy size={14} />
              Duplicate
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="gap-x-2" onSelect={actions.onDelete}>
              <Trash2 size={14} />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
    {children}
  </section>
)

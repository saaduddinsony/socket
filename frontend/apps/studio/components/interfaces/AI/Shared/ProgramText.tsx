import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from 'ui'

import { inspect, linesOf, visibleParts } from './hidden-characters'

/** Every character stands where it is in the text, whatever direction its script is read in. */
const IN_ORDER: CSSProperties = { direction: 'ltr', unicodeBidi: 'bidi-override' }

/** Above this a browser gets slow with an element for each line, so they lose their numbers. */
const MOST_NUMBERED_LINES = 5000

/** One piece of text with its hidden characters shown as their code. */
export const VisibleText = ({ text }: { text: string }) => (
  <span style={IN_ORDER}>
    {visibleParts(text).map((part, index) =>
      'text' in part ? (
        part.text
      ) : (
        <mark
          key={index}
          title={part.name}
          className="mx-px rounded-sm border border-warning-500 bg-warning-200 px-0.5 text-warning-600"
        >
          {part.code}
          {part.count > 1 && ` ×${part.count}`}
        </mark>
      )
    )}
  </span>
)

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`

export const lineCount = (text: string) => linesOf(text).length

/**
 * A program as it will run or has run: every line with its number, nothing beyond the right edge,
 * hidden characters marked, its length above it, and a note while part of it is out of sight.
 */
export function ProgramText({
  code,
  label = 'Program',
  className,
}: {
  code: string
  label?: string
  className?: string
}) {
  const box = useRef<HTMLPreElement>(null)
  const [more, setMore] = useState(false)
  const lines = useMemo(() => linesOf(code), [code])
  const { hidden, rightToLeft } = useMemo(() => inspect(code), [code])

  const look = useCallback(() => {
    const element = box.current
    if (!element) return
    setMore(element.scrollHeight - element.scrollTop - element.clientHeight > 4)
  }, [])
  useEffect(() => {
    look()
    if (!box.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(look)
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [look, code])

  const length = `${plural(lines.length, 'line', 'lines')}, ${plural([...code].length, 'character', 'characters')}`
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-foreground-light">{length}</p>
      {hidden > 0 && (
        <p role="alert" className="text-xs text-warning-600">
          This program contains {plural(hidden, 'character', 'characters')} that you would not see,
          or that would change the order in which you see the others. They are marked with their
          code, like <VisibleText text={'\u202e'} />.
        </p>
      )}
      {rightToLeft && (
        <p className="text-xs text-warning-600">
          This program contains right-to-left letters. They are shown from left to right, in the
          order the program has them.
        </p>
      )}
      <pre
        ref={box}
        aria-label={label}
        tabIndex={0}
        onScroll={look}
        style={IN_ORDER}
        className={cn(
          'max-h-[320px] overflow-y-auto rounded border border-default bg-surface-200 p-3',
          'font-mono text-xs text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]',
          className
        )}
      >
        {lines.length > MOST_NUMBERED_LINES ? (
          <VisibleText text={lines.join('')} />
        ) : (
          lines.map((line, index) => (
            <span
              key={index}
              data-line={index + 1}
              className="relative block pl-10 before:absolute before:left-0 before:w-8 before:select-none before:text-right before:text-foreground-muted before:content-[attr(data-line)]"
            >
              <VisibleText text={line} />
            </span>
          ))
        )}
      </pre>
      {more && (
        <p role="status" className="text-xs font-medium text-warning-600">
          There is more below. Scroll down in the box to read all{' '}
          {plural(lines.length, 'line', 'lines')}.
        </p>
      )}
    </div>
  )
}

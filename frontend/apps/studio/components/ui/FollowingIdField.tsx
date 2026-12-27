import { Check, Copy, Pencil, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn, copyToClipboard, Input_Shadcn_ } from 'ui'

/**
 * The text to show while `target` is being reached one character at a time: what is wrong is
 * taken away from the end first, then the rest is added. It reads as someone typing along.
 */
export function nextGhostText(shown: string, target: string, step = 1): string {
  if (shown === target) return shown
  if (!target.startsWith(shown)) {
    let common = 0
    while (common < shown.length && shown[common] === target[common]) common += 1
    return shown.slice(0, Math.max(common, shown.length - step))
  }
  return target.slice(0, shown.length + step)
}

const prefersReducedMotion = () =>
  typeof window === 'undefined' ||
  typeof window.matchMedia !== 'function' ||
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

const GHOST_START_DELAY = 90
const GHOST_STEP_INTERVAL = 26

/** `target`, reached a character at a time and a moment late. At once when motion is reduced. */
export function useGhostText(target: string): { text: string; typing: boolean } {
  const [shown, setShown] = useState(target)
  const shownRef = useRef(target)

  useEffect(() => {
    if (shownRef.current === target) return
    if (prefersReducedMotion()) {
      shownRef.current = target
      setShown(target)
      return
    }

    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      // A long way to go is covered in bigger steps, so the text never trails far behind
      const distance = Math.abs(target.length - shownRef.current.length)
      const next = nextGhostText(shownRef.current, target, distance > 16 ? 3 : 1)
      shownRef.current = next
      setShown(next)
      if (next !== target) timer = setTimeout(tick, GHOST_STEP_INTERVAL)
    }
    timer = setTimeout(tick, GHOST_START_DELAY)
    return () => clearTimeout(timer)
  }, [target])

  return { text: shown, typing: shown !== target }
}

export interface FollowingIdFieldProps {
  /** id of the text field, for a label */
  id: string
  /** What this is, in words: "Project ID", "Organization slug" */
  label: string
  /** The value as it will be saved */
  value: string
  /** The value that is saved now. Leave out where nothing is saved yet. */
  savedValue?: string
  /** Whether the value is following the name. It is then shown as text, not as a field. */
  following: boolean
  /** Someone typed a value. The owner stops following the name. */
  onType: (value: string) => void
  /** Go back to following the name. */
  onFollow: () => void
  /** Makes what is typed fit the rules of the value while it is typed */
  clean: (text: string) => string
  maxLength?: number
  invalid?: boolean
  /** No editing: text and Copy only */
  readOnly?: boolean
  /** Shown while there is no value, such as before a name is typed */
  placeholder?: string
  /** name of the text field. The id when left out. */
  name?: string
  /** id of the element that describes the field */
  'aria-describedby'?: string
  className?: string
}

const iconButton =
  'inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full border border-strong bg-surface-100 px-2.5 text-xs text-foreground-light transition-colors hover:border-stronger hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-600'

/**
 * A slug or ID that belongs to a name. While it follows the name it is plain text that types
 * itself along, with Copy beside it. A click turns it into a field, and from then on it keeps
 * what was typed until it is told to follow the name again.
 */
export const FollowingIdField = ({
  id,
  label,
  value,
  savedValue,
  following,
  onType,
  onFollow,
  clean,
  maxLength,
  invalid,
  readOnly,
  placeholder = 'Follows the name',
  name,
  'aria-describedby': describedBy,
  className,
}: FollowingIdFieldProps) => {
  const { text, typing } = useGhostText(value)
  const [copied, setCopied] = useState(false)
  const [focusNext, setFocusNext] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    if (following || !focusNext) return
    inputRef.current?.focus()
    setFocusNext(false)
  }, [following, focusNext])

  // What is saved is what works today, so that is what Copy gives
  const copyValue = savedValue ?? value
  const unsaved = savedValue !== undefined && savedValue !== value
  const lower = label.charAt(0).toLowerCase() + label.slice(1)

  const startEditing = () => {
    if (readOnly) return
    setFocusNext(true)
    onType(value)
  }

  const copyButton = copyValue ? (
    <button
      type="button"
      className={iconButton}
      aria-label={unsaved ? `Copy the saved ${lower}, ${copyValue}` : `Copy ${lower}`}
      onClick={() => copyToClipboard(copyValue, () => setCopied(true))}
    >
      {copied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.5} />}
      <span aria-live="polite" className={copied ? undefined : 'hidden sm:inline'}>
        {copied ? 'Copied' : 'Copy'}
      </span>
    </button>
  ) : null

  return (
    <div className={cn('w-full space-y-2', className)}>
      <div className="flex w-full items-center gap-2">
        {following || readOnly ? (
          <>
            <button
              type="button"
              id={id}
              data-value={value}
              disabled={readOnly}
              aria-label={
                readOnly ? `${label}: ${value}` : `${label}: ${value || placeholder}. Edit`
              }
              aria-describedby={describedBy}
              title={readOnly ? undefined : `Edit the ${lower}`}
              onClick={startEditing}
              className={cn(
                'group flex h-[34px] min-w-0 flex-1 items-center rounded-md border border-transparent px-0 text-left font-mono text-sm',
                !readOnly &&
                  'cursor-text hover:border-control hover:px-3 focus-visible:border-control focus-visible:px-3 focus-visible:outline-none transition-[padding,border-color] duration-150 motion-reduce:transition-none',
                invalid ? 'text-destructive' : 'text-foreground'
              )}
            >
              {text ? (
                <span className="truncate">{text}</span>
              ) : (
                !typing && <span className="truncate text-foreground-muted">{placeholder}</span>
              )}
              {typing && (
                <span
                  aria-hidden
                  className="ml-px inline-block h-4 w-px shrink-0 animate-pulse bg-foreground"
                />
              )}
            </button>
            {copyButton}
            {!readOnly && (
              <button
                type="button"
                className={iconButton}
                aria-label={`Edit ${lower}`}
                onClick={startEditing}
              >
                <Pencil size={12} strokeWidth={1.5} />
                <span className="hidden sm:inline">Edit</span>
              </button>
            )}
          </>
        ) : (
          <>
            <Input_Shadcn_
              ref={inputRef}
              id={id}
              name={name ?? id}
              value={value}
              className="min-w-0 flex-1 font-mono"
              maxLength={maxLength}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-label={label}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              onChange={(event) => onType(clean(event.target.value))}
            />
            {savedValue !== undefined && copyButton}
            <button
              type="button"
              className={iconButton}
              aria-label={`Let the ${lower} follow the name again`}
              title="Follow the name again"
              onClick={onFollow}
            >
              <Undo2 size={12} strokeWidth={1.5} />
              <span className="hidden sm:inline">Follow name</span>
            </button>
          </>
        )}
      </div>
      {unsaved && (
        <p className="text-xs text-foreground-light">
          Not saved yet. Copy still gives{' '}
          <span className="font-mono text-foreground">{copyValue}</span>.
        </p>
      )}
    </div>
  )
}

import { useMonaco } from '@monaco-editor/react'
import { FileCode2, FileText, Plus, Rocket, Star, Trash2, Undo2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Badge, Button, Card, cn, Input_Shadcn_ } from 'ui'
import { ConfirmationModal } from 'ui-patterns/Dialogs/ConfirmationModal'

import { useIsOwner } from './PhpFunctions'
import {
  changedFiles,
  editorLanguage,
  filePathProblem,
  isCodeFile,
  sortFilePaths,
} from './ServerFunctions.utils'
import CodeEditor from '@/components/ui/CodeEditor/CodeEditor'
import { useUpdateFunctionMutation, type FunctionDetail } from '@/data/functions/functions-query'
import { BUILT_IN_PHP } from '@/lib/api/self-hosted/functions/templates-php'

const noop = () => {}

/**
 * The files of one function. Nothing runs until "Deploy" is pressed: the editor holds a
 * copy, and the page says which files differ from what is running.
 */
export const FunctionEditor = ({
  projectRef,
  fn,
  onDirtyChange,
}: {
  projectRef?: string
  fn: FunctionDetail
  onDirtyChange?: (dirty: boolean) => void
}) => {
  const monaco = useMonaco()
  const [files, setFiles] = useState<Record<string, string>>(fn.files)
  const [entrypoint, setEntrypoint] = useState(fn.entrypoint)
  const [active, setActive] = useState(fn.entrypoint)
  const [newPath, setNewPath] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const isOwner = useIsOwner()
  const { mutate: deploy, isPending: isDeploying } = useUpdateFunctionMutation(projectRef, fn.slug)

  // Functions run on Deno: its globals and `npm:` imports are unknown to the editor's
  // TypeScript, so it checks the syntax only and leaves the rest to the runtime.
  useEffect(() => {
    monaco?.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: true,
      noSyntaxValidation: false,
    })
  }, [monaco])

  const changed = useMemo(() => changedFiles(fn.files, files), [fn.files, files])
  const dirty = changed.length > 0 || entrypoint !== fn.entrypoint
  const paths = useMemo(() => sortFilePaths(Object.keys(files), entrypoint), [files, entrypoint])
  const shown = active in files ? active : entrypoint

  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange])

  // Leaving the page with changes that were never deployed
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const newPathProblem = newPath ? filePathProblem(newPath.trim(), paths) : null

  const addFile = () => {
    const path = (newPath ?? '').trim()
    const problem = filePathProblem(path, paths)
    if (problem) return toast.error(problem)
    setFiles((current) => ({ ...current, [path]: '' }))
    setActive(path)
    setNewPath(null)
  }

  const removeFile = (path: string) => {
    setFiles((current) => {
      const { [path]: _removed, ...rest } = current
      return rest
    })
    setRemoving(null)
  }

  const onDeploy = () =>
    deploy(
      { files, entrypoint },
      {
        onSuccess: (updated) => {
          setFiles(updated.files)
          setEntrypoint(updated.entrypoint)
          toast.success(`Deployed version ${updated.version}. It answers within a few seconds.`)
        },
        onError: (error) => toast.error(error.message),
      }
    )

  const onDiscard = () => {
    setFiles(fn.files)
    setEntrypoint(fn.entrypoint)
    setActive(fn.entrypoint)
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-foreground-light">
          <Badge>
            Version {fn.version} {fn.waits_for_owner ? 'waits for an owner' : 'is running'}
          </Badge>
          {dirty && (
            <span>
              {changed.length > 0
                ? `${changed.length} file${changed.length === 1 ? '' : 's'} changed, not deployed`
                : 'Start file changed, not deployed'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {dirty && (
            <Button
              type="default"
              icon={<Undo2 size={14} />}
              onClick={onDiscard}
              disabled={isDeploying}
            >
              Discard changes
            </Button>
          )}
          <Button
            type="primary"
            icon={<Rocket size={14} />}
            onClick={onDeploy}
            loading={isDeploying}
            disabled={!dirty || (entrypoint.endsWith('.php') && !isOwner)}
          >
            Deploy
          </Button>
        </div>
      </div>

      <Card className="flex flex-col md:flex-row md:h-[560px]">
        <div className="flex flex-col md:w-56 shrink-0 border-b md:border-b-0 md:border-r border-default">
          <div className="flex items-center justify-between px-4 py-3 border-b border-default">
            <p className="text-xs uppercase tracking-wide text-foreground-lighter">Files</p>
            <Button
              type="text"
              size="tiny"
              className="px-1"
              icon={<Plus size={14} />}
              aria-label="Add a file"
              onClick={() => setNewPath('')}
            />
          </div>
          <ul className="flex md:flex-col gap-0.5 overflow-auto p-2 max-md:max-h-40 max-md:flex-wrap">
            {paths.map((path) => (
              <li key={path} className="group relative">
                <button
                  type="button"
                  onClick={() => setActive(path)}
                  title={path}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm',
                    path === shown
                      ? 'bg-surface-300 text-foreground'
                      : 'text-foreground-light hover:bg-surface-200'
                  )}
                >
                  {isCodeFile(path) ? (
                    <FileCode2 size={14} className="shrink-0" />
                  ) : (
                    <FileText size={14} className="shrink-0" />
                  )}
                  <span className="truncate md:pr-10">{path}</span>
                  {changed.includes(path) && (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-warning"
                      aria-label="Changed, not deployed"
                    />
                  )}
                </button>
                <div className="absolute right-1 top-1/2 -translate-y-1/2 hidden md:flex items-center">
                  {path === entrypoint ? (
                    <span title="The start file" className="px-1 text-foreground-lighter">
                      <Star size={12} fill="currentColor" />
                    </span>
                  ) : (
                    <span className="hidden group-hover:flex group-focus-within:flex items-center">
                      {isCodeFile(path) && (
                        <Button
                          type="text"
                          size="tiny"
                          className="px-1"
                          icon={<Star size={12} />}
                          aria-label={`Make ${path} the start file`}
                          title="Make this the start file"
                          onClick={() => setEntrypoint(path)}
                        />
                      )}
                      <Button
                        type="text"
                        size="tiny"
                        className="px-1"
                        icon={<Trash2 size={12} />}
                        aria-label={`Delete ${path}`}
                        title="Delete this file"
                        onClick={() => setRemoving(path)}
                      />
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {newPath !== null && (
            <div className="flex flex-col gap-1 border-t border-default p-2">
              <Input_Shadcn_
                autoFocus
                size="tiny"
                placeholder="lib/util.ts"
                aria-label="Path of the new file"
                value={newPath}
                onChange={(event) => setNewPath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') addFile()
                  if (event.key === 'Escape') setNewPath(null)
                }}
              />
              {newPathProblem && newPath && (
                <p className="text-xs text-destructive">{newPathProblem}</p>
              )}
              <div className="flex gap-1">
                <Button type="default" size="tiny" onClick={addFile} disabled={!newPath.trim()}>
                  Add
                </Button>
                <Button type="text" size="tiny" onClick={() => setNewPath(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
        <div className="relative min-w-0 h-[420px] shrink-0 md:h-auto md:flex-1 md:shrink">
          <CodeEditor
            id={`file:///functions/${fn.slug}/${shown}`}
            language={editorLanguage(shown)}
            autofocus={false}
            value={files[shown] ?? ''}
            onInputChange={(value) => setFiles((current) => ({ ...current, [shown]: value ?? '' }))}
            actions={{
              placeholderFill: { enabled: false },
              formatDocument: { enabled: false, callback: noop },
            }}
            options={{ wordWrap: 'off', padding: { top: 12, bottom: 12 } }}
          />
        </div>
      </Card>

      {entrypoint.endsWith('.php') ? (
        <p className="text-xs text-foreground-lighter">
          The start file returns a function that gets{' '}
          <code className="text-code-inline">$socket</code>:{' '}
          {BUILT_IN_PHP.map(({ code, does }, at) => (
            <span key={code}>
              <code className="text-code-inline">{code}</code> {does}
              {at < BUILT_IN_PHP.length - 1 ? ', ' : '.'}
            </span>
          ))}
        </p>
      ) : (
        <p className="text-xs text-foreground-lighter">
          Functions run on Deno. Import packages with a version, for example{' '}
          <code className="text-code-inline">npm:zod@3</code> or{' '}
          <code className="text-code-inline">jsr:@std/encoding@1</code>: they are downloaded the
          first time the function runs, so the server needs internet access for that.
        </p>
      )}

      <ConfirmationModal
        visible={removing !== null}
        variant="destructive"
        title={`Delete ${removing}?`}
        confirmLabel="Delete file"
        onCancel={() => setRemoving(null)}
        onConfirm={() => removing && removeFile(removing)}
      >
        <p className="text-sm text-foreground-light">
          The file leaves the editor now and the running function when you deploy.
        </p>
      </ConfirmationModal>
    </div>
  )
}

import { AlertCircle, CheckCircle2, FileCode, Loader2, Play, RotateCcw, Upload } from 'lucide-react'
import { useRef, useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import { Badge, Button, cn } from 'ui'

const EXTENSIONS = ['.sql', '.sql.gz', '.dump']

interface BenchoUploadDropzoneProps {
  projectRef: string
  onImportComplete?: () => void
}

type ImportState = { phase: 'idle' | 'restoring' | 'success' } | { phase: 'error'; message: string }

const formatSize = (bytes: number) =>
  bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`

export function BenchoUploadDropzone({ projectRef, onImportComplete }: BenchoUploadDropzoneProps) {
  const [isDragOver, setIsDragOver] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [state, setState] = useState<ImportState>({ phase: 'idle' })
  const fileInputRef = useRef<HTMLInputElement>(null)

  const selectFile = (selected?: File) => {
    if (!selected) return
    if (!EXTENSIONS.some((extension) => selected.name.toLowerCase().endsWith(extension))) {
      toast.error(`Choose a ${EXTENSIONS.join(', ')} file`)
      return
    }
    setFile(selected)
    setState({ phase: 'idle' })
  }

  const handleDrag = (event: DragEvent, isOver: boolean) => {
    event.preventDefault()
    setIsDragOver(isOver)
  }

  const reset = () => {
    setFile(null)
    setState({ phase: 'idle' })
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const startRestore = async () => {
    if (!file) return
    setState({ phase: 'restoring' })
    try {
      const response = await fetch(`/api/platform/database/${projectRef}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      })
      if (!response.ok) {
        // A proxy in front of Socket can answer with a page that is not JSON
        const body = await response.json().catch(() => null)
        throw new Error(body?.error?.message ?? `The server answered with ${response.status}`)
      }
      setState({ phase: 'success' })
      onImportComplete?.()
    } catch (error) {
      setState({
        phase: 'error',
        message: error instanceof Error ? error.message : 'The restore failed',
      })
    }
  }

  return (
    <div className="w-full">
      <input
        ref={fileInputRef}
        type="file"
        accept=".sql,.gz,.dump"
        className="hidden"
        onChange={(event) => selectFile(event.target.files?.[0])}
      />

      {!file && (
        <button
          type="button"
          onDragEnter={(event) => handleDrag(event, true)}
          onDragOver={(event) => handleDrag(event, true)}
          onDragLeave={(event) => handleDrag(event, false)}
          onDrop={(event) => {
            handleDrag(event, false)
            selectFile(event.dataTransfer.files[0])
          }}
          onClick={() => fileInputRef.current?.click()}
          className={cn(
            'w-full rounded-[24px] border-2 border-dashed p-10 flex flex-col items-center text-center transition-colors',
            isDragOver
              ? 'border-brand-500 bg-brand-500/10'
              : 'border-default bg-surface-100 hover:border-foreground-muted'
          )}
        >
          <Upload size={28} className="text-foreground-light" />
          <span className="text-sm font-medium text-foreground mt-4">
            Drop a database file here, or <span className="underline">browse</span>
          </span>
          <span className="text-xs text-foreground-lighter mt-1.5 max-w-md">
            SQL files (.sql, .sql.gz) and pg_dump archives (.dump)
          </span>
        </button>
      )}

      {file && (
        <div className="rounded-lg border border-default bg-surface-100 p-6">
          <div className="flex items-center gap-3">
            <FileCode size={20} className="text-foreground-light shrink-0" />
            <span className="text-sm font-medium text-foreground truncate">{file.name}</span>
            <Badge>{formatSize(file.size)}</Badge>
          </div>

          <div role="status" className="mt-4 text-xs text-foreground-light">
            {state.phase === 'restoring' && (
              <span className="flex items-center gap-2">
                <Loader2 size={14} className="animate-spin" />
                Uploading and restoring. Keep this page open, a large file can take a while.
              </span>
            )}
            {state.phase === 'success' && (
              <span className="flex items-center gap-2">
                <CheckCircle2 size={14} className="text-brand-500" />
                The file was restored completely.
              </span>
            )}
          </div>

          {state.phase === 'error' && (
            <div
              role="alert"
              className="flex gap-2 rounded-md border border-destructive-400 bg-destructive-200 p-3 text-xs text-destructive"
            >
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="m-0">Nothing was changed. The restore stopped with this error:</p>
                <pre className="mt-1 whitespace-pre-wrap break-words font-mono">
                  {state.message}
                </pre>
              </div>
            </div>
          )}

          <div className="mt-6 flex justify-end gap-2">
            {state.phase !== 'restoring' && (
              <Button type="default" onClick={reset}>
                Choose another file
              </Button>
            )}
            {state.phase === 'idle' && (
              <Button type="primary" icon={<Play size={14} />} onClick={startRestore}>
                Restore this file
              </Button>
            )}
            {state.phase === 'error' && (
              <Button type="default" icon={<RotateCcw size={14} />} onClick={startRestore}>
                Try again
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

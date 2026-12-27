import { useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  cn,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetSection,
  SheetTitle,
  Switch,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'

import { DestinationFields, Field } from './DestinationFields'
import {
  checkConfig,
  checkSettings,
  draftOf,
  isConnectionChanged,
  newDraft,
  type PipelineDraft,
} from './Pipelines.utils'
import { TablePicker } from './TablePicker'
import { testPipelineDestination, usePipelineMutation } from '@/data/pipelines/pipelines-query'
import {
  DISK_LIMITS_MB,
  formatBytes,
  KIND_NAMES,
  PIPELINE_KINDS,
  type Pipeline,
  type PipelineKind,
} from '@/lib/pipelines/pipelines'

const KIND_NOTES: Record<PipelineKind, string> = {
  postgres: 'A copy of each table, kept the same',
  clickhouse: 'Tables for reports over a lot of rows',
  http: 'Each change as JSON, to your own code',
}

type Props = {
  projectRef: string
  /** The one to change, or none to make a new one */
  pipeline?: Pipeline
  onClose: () => void
}

export const PipelineSheet = ({ projectRef, pipeline, onClose }: Props) => {
  const [draft, setDraft] = useState<PipelineDraft>(() =>
    pipeline ? draftOf(pipeline) : newDraft()
  )
  const [problem, setProblem] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const { mutate, isPending: isSaving } = usePipelineMutation(projectRef)

  const change = (part: Partial<PipelineDraft>) => {
    setProblem(null)
    setDraft((before) => ({ ...before, ...part }))
  }
  const changeField = (name: string, value: string | undefined) => {
    setProblem(null)
    setDraft((before) => {
      const { [name]: _, ...others } = before.fields
      return { ...before, fields: value === undefined ? others : { ...others, [name]: value } }
    })
  }

  const test = async () => {
    const config = checkConfig(draft)
    if (!config.ok) return setProblem(config.message)
    setTesting(true)
    setProblem(null)
    try {
      await testPipelineDestination(projectRef, {
        id: pipeline?.id,
        kind: draft.kind,
        config: config.value,
      })
      toast.success('The connection works')
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The connection does not work')
    } finally {
      setTesting(false)
    }
  }

  const save = () => {
    const settings = checkSettings(draft)
    if (!settings.ok) return setProblem(settings.message)
    const config = checkConfig(draft)
    if (!config.ok) return setProblem(config.message)
    const { copy_existing: _, ...changeable } = settings.value
    mutate(
      pipeline
        ? {
            do: 'update',
            id: pipeline.id,
            body: {
              ...changeable,
              ...(isConnectionChanged(draft, pipeline) ? { config: config.value } : {}),
            },
          }
        : {
            do: 'create',
            body: { ...settings.value, kind: draft.kind, config: config.value },
          },
      {
        onSuccess: () => {
          toast.success(pipeline ? 'The pipeline is changed' : 'The pipeline is starting')
          onClose()
        },
        onError: (error) => setProblem(error.message),
      }
    )
  }

  return (
    <Sheet open onOpenChange={(open) => !open && !isSaving && onClose()}>
      <SheetContent size="lg" className="flex w-full flex-col gap-0 md:w-2/3">
        <SheetHeader>
          <SheetTitle>{pipeline ? `Change ${pipeline.name}` : 'New pipeline'}</SheetTitle>
          <SheetDescription className="sr-only">
            Where the changes go, which tables are sent and how much disk may be used
          </SheetDescription>
        </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            save()
          }}
        >
          <div className="flex-1 divide-y overflow-y-auto">
            <SheetSection className="space-y-5 py-5">
              <Field label="Name">
                {(props) => (
                  <Input_Shadcn_
                    {...props}
                    value={draft.name}
                    maxLength={80}
                    placeholder="Reports"
                    onChange={(event) => change({ name: event.target.value })}
                  />
                )}
              </Field>
              {!pipeline && (
                <fieldset>
                  <legend className="mb-1.5 text-sm text-foreground">Where the changes go</legend>
                  <div className="grid gap-2 sm:grid-cols-3">
                    {PIPELINE_KINDS.map((kind) => (
                      <label
                        key={kind}
                        className={cn(
                          'cursor-pointer rounded-md border px-3 py-2.5 transition-colors',
                          'focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-foreground-lighter',
                          draft.kind === kind
                            ? 'border-foreground bg-surface-200'
                            : 'hover:bg-surface-200'
                        )}
                      >
                        <input
                          type="radio"
                          name="kind"
                          className="sr-only"
                          checked={draft.kind === kind}
                          onChange={() => change({ kind, fields: newDraft(kind).fields })}
                        />
                        <span className="block text-sm text-foreground">{KIND_NAMES[kind]}</span>
                        <span className="mt-0.5 block text-xs text-foreground-lighter">
                          {KIND_NOTES[kind]}
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <DestinationFields
                draft={draft}
                saved={pipeline?.secrets ?? []}
                isFixed={!!pipeline}
                onChange={changeField}
              />
              {pipeline && (
                <p className="text-xs text-foreground-lighter">
                  To send to another place, make a new pipeline.
                </p>
              )}
              <Button type="default" htmlType="button" loading={testing} onClick={test}>
                Test the connection
              </Button>
            </SheetSection>

            <SheetSection className="space-y-4 py-5">
              <div>
                <h3 className="text-sm text-foreground">Tables</h3>
                <p className="mt-1 text-xs text-foreground-lighter">
                  {pipeline
                    ? `${pipeline.copy_existing ? 'A table you add is copied first. ' : ''}One you take out stays at the destination as it is.`
                    : 'Each needs a primary key, so that a changed row can be found again.'}
                </p>
              </div>
              <TablePicker
                projectRef={projectRef}
                value={draft.tables}
                onChange={(tables) => change({ tables })}
              />
              {!pipeline && (
                <label className="flex items-start justify-between gap-6">
                  <span>
                    <span className="block text-sm text-foreground">
                      Send the rows that are there now
                    </span>
                    <span className="mt-1 block text-xs text-foreground-lighter">
                      Without this, only what changes from now on is sent.
                    </span>
                  </span>
                  <Switch
                    checked={draft.copyExisting}
                    onCheckedChange={(copyExisting) => change({ copyExisting })}
                  />
                </label>
              )}
            </SheetSection>

            <SheetSection className="py-5">
              <Field
                label="Disk limit"
                hint="While the destination is away or the pipeline is paused, your database keeps the changes on its disk. Past this limit they are let go, and the pipeline has to copy its tables again."
              >
                {(props) => (
                  <Select_Shadcn_
                    value={String(draft.diskLimitMb)}
                    onValueChange={(value) => change({ diskLimitMb: Number(value) })}
                  >
                    <SelectTrigger_Shadcn_ {...props} className="max-w-40">
                      <SelectValue_Shadcn_ />
                    </SelectTrigger_Shadcn_>
                    <SelectContent_Shadcn_>
                      {DISK_LIMITS_MB.map((limit) => (
                        <SelectItem_Shadcn_ key={limit} value={String(limit)}>
                          {formatBytes(limit * 1024 * 1024)}
                        </SelectItem_Shadcn_>
                      ))}
                    </SelectContent_Shadcn_>
                  </Select_Shadcn_>
                )}
              </Field>
            </SheetSection>
          </div>
          {problem && (
            <div className="border-t px-5 py-3">
              <Admonition type="warning" title={problem} className="mb-0" />
            </div>
          )}
          <SheetFooter className="shrink-0">
            <Button type="default" htmlType="button" disabled={isSaving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="primary" htmlType="submit" loading={isSaving}>
              {pipeline ? 'Save' : 'Start pipeline'}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  )
}

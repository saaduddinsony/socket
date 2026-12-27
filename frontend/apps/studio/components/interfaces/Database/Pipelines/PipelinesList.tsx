import { ArrowRightLeft, Plus } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'
import { PageContainer } from 'ui-patterns/PageContainer'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { PipelineCard } from './PipelineCard'
import { PipelineSheet } from './PipelineSheet'
import {
  usePipelineMutation,
  usePipelinesQuery,
  type PipelineChange,
} from '@/data/pipelines/pipelines-query'
import type { Pipeline } from '@/lib/pipelines/pipelines'

export const PipelinesList = ({ projectRef }: { projectRef: string }) => {
  const { data: pipelines, error, isPending, refetch } = usePipelinesQuery(projectRef)
  const { mutate, isPending: isChanging, variables } = usePipelineMutation(projectRef)
  const [sheet, setSheet] = useState<{ pipeline?: Pipeline } | null>(null)
  const [asking, setAsking] = useState<{ what: 'delete' | 'start-over'; pipeline: Pipeline }>()

  const change = (next: PipelineChange, done: string) =>
    mutate(next, {
      onSuccess: () => {
        toast.success(done)
        setAsking(undefined)
      },
      onError: (cause) => toast.error(cause.message),
    })
  const busyId = isChanging && variables && 'id' in variables ? variables.id : null

  const newButton = (
    <Button type="primary" icon={<Plus />} onClick={() => setSheet({})}>
      New pipeline
    </Button>
  )

  return (
    <PageContainer size="default" className="py-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-xl">
          <h1 className="text-2xl text-foreground">Pipelines</h1>
          <p className="mt-1 text-sm text-foreground-light">
            Send every change in your tables to another database or to your own code, moments after
            it happens.
          </p>
        </div>
        {!!pipelines?.length && newButton}
      </div>

      <div className="mt-6">
        {isPending && <GenericSkeletonLoader />}
        {error && !pipelines && (
          <Admonition
            type="warning"
            title="The pipelines could not be read"
            description={error.message}
          >
            <Button type="default" className="mt-3" onClick={() => refetch()}>
              Try again
            </Button>
          </Admonition>
        )}
        {pipelines?.length === 0 && (
          <EmptyStatePresentational
            icon={ArrowRightLeft}
            title="No pipelines yet"
            description="Pick the tables and where they go: another Postgres, ClickHouse, or an address of yours. Rows that are there now are sent first."
          >
            {newButton}
          </EmptyStatePresentational>
        )}
        {!!pipelines?.length && (
          <div className="space-y-4">
            {pipelines.map((pipeline) => (
              <PipelineCard
                key={pipeline.id}
                pipeline={pipeline}
                isBusy={busyId === pipeline.id}
                onEdit={() => setSheet({ pipeline })}
                onPause={() =>
                  change(
                    { do: 'update', id: pipeline.id, body: { enabled: false } },
                    `${pipeline.name} is paused`
                  )
                }
                onResume={() =>
                  change(
                    { do: 'update', id: pipeline.id, body: { enabled: true } },
                    `${pipeline.name} goes on`
                  )
                }
                onStartOver={() => setAsking({ what: 'start-over', pipeline })}
                onDelete={() => setAsking({ what: 'delete', pipeline })}
              />
            ))}
          </div>
        )}
      </div>

      {sheet && (
        <PipelineSheet
          projectRef={projectRef}
          pipeline={sheet.pipeline}
          onClose={() => setSheet(null)}
        />
      )}

      <ConfirmationModal
        visible={asking?.what === 'delete'}
        variant="destructive"
        title={`Delete ${asking?.pipeline.name}?`}
        confirmLabel="Delete pipeline"
        loading={isChanging}
        onCancel={() => setAsking(undefined)}
        onConfirm={() =>
          asking &&
          change({ do: 'delete', id: asking.pipeline.id }, `${asking.pipeline.name} is deleted`)
        }
      >
        <p className="text-sm text-foreground-light">
          It stops sending changes. What it already sent stays at the destination.
        </p>
      </ConfirmationModal>

      <ConfirmationModal
        visible={asking?.what === 'start-over'}
        title={`Start ${asking?.pipeline.name} over?`}
        confirmLabel="Start over"
        loading={isChanging}
        onCancel={() => setAsking(undefined)}
        onConfirm={() =>
          asking &&
          change(
            { do: 'start-over', id: asking.pipeline.id },
            `${asking.pipeline.name} starts over`
          )
        }
      >
        <p className="text-sm text-foreground-light">{asking && startOverText(asking.pipeline)}</p>
      </ConfirmationModal>
    </PageContainer>
  )
}

export function startOverText({ kind, copy_existing }: Pick<Pipeline, 'kind' | 'copy_existing'>) {
  if (!copy_existing) {
    return 'It follows changes from this moment on. Changes that were not sent yet are skipped.'
  }
  return kind === 'http'
    ? 'All rows of its tables are sent to your address again, then it follows changes from there.'
    : 'Its tables at the destination are emptied and all rows are copied again, then it follows changes from there.'
}

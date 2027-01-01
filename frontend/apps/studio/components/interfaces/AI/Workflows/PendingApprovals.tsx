import { useState } from 'react'
import { Check, Clock, ShieldQuestion, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button_Shadcn_ as Button } from 'ui'

import { cn } from '@/lib/utils'
import { usePendingApprovalsQuery } from '@/data/ai-workflows/approvals-query'
import { useDecideApprovalMutation } from '@/data/ai-workflows/approvals-mutations'
import type { ApprovalSummary, PendingApproval } from '@/lib/ai-api/workflows-api'

function deadlineLabel(iso: string | null): string | null {
  if (!iso) return null
  const ms = new Date(iso).getTime() - Date.now()
  if (ms <= 0) return 'overdue'
  const mins = Math.round(ms / 60000)
  if (mins < 60) return `${mins}m left`
  const hrs = Math.round(mins / 60)
  if (hrs < 48) return `${hrs}h left`
  return `${Math.round(hrs / 24)}d left`
}

/** What the run will do once approved: each step with its values filled in, secrets already hidden
 * by the server, and a note where a value is only known once the run continues. */
function WillRun({ summary }: { summary: ApprovalSummary | null }) {
  const steps = summary?.will_run ?? []
  if (steps.length === 0) {
    return <p className="text-xs text-foreground-light">No further steps to show.</p>
  }
  return (
    <div className="flex flex-col gap-2">
      {steps.map((step) => (
        <div key={step.block_id} className="rounded border border-default bg-surface-100 p-2">
          <div className="text-xs font-medium text-foreground">
            {step.name || step.block_id}
            {step.type ? <span className="text-foreground-light"> · {step.type}</span> : null}
          </div>
          {Object.keys(step.values ?? {}).length > 0 && (
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
              {Object.entries(step.values).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-xs text-foreground-light">{k}</dt>
                  <dd className="text-xs text-foreground break-all">
                    {typeof v === 'string' ? v : JSON.stringify(v)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {step.determined_later && step.determined_later.length > 0 && (
            <p className="mt-1 rounded border border-warning-500 bg-warning-200 px-1.5 py-1 text-xs text-warning-600">
              Not covered by this approval — set from an earlier step once the run continues:{' '}
              {step.determined_later.join(', ')}
            </p>
          )}
        </div>
      ))}
    </div>
  )
}

function ApprovalCard({ approval }: { approval: PendingApproval }) {
  const decide = useDecideApprovalMutation()
  const [busy, setBusy] = useState<false | 'approve' | 'deny'>(false)

  const answer = async (decision: 'approve' | 'deny') => {
    const reason =
      decision === 'deny'
        ? (typeof window !== 'undefined' ? window.prompt('Reason for denying (optional)') : null) ??
          undefined
        : undefined
    setBusy(decision)
    try {
      await decide.mutateAsync({
        workflowId: approval.workflow_id,
        executionId: approval.execution_id,
        approvalId: approval.approval_id,
        decision,
        reason,
      })
      toast.success(decision === 'approve' ? 'Approved — the run is continuing' : 'Denied')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not record your answer'
      toast.error(msg)
    } finally {
      setBusy(false)
    }
  }

  const deadline = deadlineLabel(approval.deadline)
  const roles = approval.approvers?.roles ?? []

  return (
    <div className="rounded-md border border-default bg-surface-100 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ShieldQuestion size={15} className="text-foreground-light shrink-0" />
            <span className="truncate">{approval.workflow_name || approval.workflow_id}</span>
          </div>
          <p className="mt-0.5 text-xs text-foreground-light">
            Waiting for approval at “{approval.block_id}”
            {roles.length > 0 ? ` · ${roles.join(', ')}` : ''}
          </p>
        </div>
        {deadline && (
          <span
            className={cn(
              'flex items-center gap-1 whitespace-nowrap text-xs',
              deadline === 'overdue' ? 'text-warning' : 'text-foreground-light'
            )}
          >
            <Clock size={12} />
            {deadline}
          </span>
        )}
      </div>

      <div className="mt-2">
        <WillRun summary={approval.summary} />
      </div>

      <div className="mt-3 flex items-center gap-2">
        <Button
          size="tiny"
          disabled={busy !== false}
          loading={busy === 'approve'}
          onClick={() => answer('approve')}
        >
          <Check size={14} className="mr-1" />
          Approve
        </Button>
        <Button
          size="tiny"
          type="default"
          disabled={busy !== false}
          loading={busy === 'deny'}
          onClick={() => answer('deny')}
        >
          <X size={14} className="mr-1" />
          Deny
        </Button>
      </div>
    </div>
  )
}

/** The project's pending workflow approvals, for the dashboard. Hidden when there are none. */
export function PendingApprovals({ className }: { className?: string }) {
  const { data, isLoading } = usePendingApprovalsQuery()
  const pending = data?.pending ?? []

  if (isLoading || pending.length === 0) return null

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <h3 className="text-sm font-medium text-foreground">
        Approvals waiting on you ({pending.length})
      </h3>
      <div className="flex flex-col gap-2">
        {pending.map((a) => (
          <ApprovalCard key={a.approval_id} approval={a} />
        ))}
      </div>
    </div>
  )
}

export default PendingApprovals

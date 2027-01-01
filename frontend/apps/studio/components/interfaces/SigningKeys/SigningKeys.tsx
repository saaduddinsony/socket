import { PermissionAction } from '@supabase/shared-types/out/constants'
import { useParams } from 'common'
import { useState } from 'react'
import { Badge, Button, Card, CardContent, CardFooter } from 'ui'
import { Admonition } from 'ui-patterns'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { NewestKeys } from './NewestKeys'
import { SignInTokens } from './SignInTokens'
import {
  BUSY_TEXTS,
  describeOldUse,
  NEXT_STEP,
  quietForAWeek,
  RESTART_TEXT,
  STATE_TEXTS,
  stillInUse,
  UNDO_TEXTS,
  USE_LABELS,
} from './SigningKeys.utils'
import AlertError from '@/components/ui/AlertError'
import NoPermission from '@/components/ui/NoPermission'
import { TextConfirmModal } from '@/components/ui/TextConfirmModalWrapper'
import {
  type SigningAction,
  type SigningView,
  useSigningKeysQuery,
  useSigningStepMutation,
} from '@/data/config/signing-keys-query'
import { useAsyncCheckPermissions } from '@/hooks/misc/useCheckPermissions'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { IS_PHP_EDITION } from '@/lib/edition'

type SectionProps = {
  view: SigningView
  canEdit: boolean
  onAsk: (action: SigningAction) => void
}

const CurrentState = ({ view, canEdit, onAsk }: SectionProps) => {
  const state = STATE_TEXTS[view.step]
  const next = NEXT_STEP[view.step]
  const undo = view.canUndo ? UNDO_TEXTS[view.step] : undefined

  return (
    <Card>
      <CardContent className="space-y-1">
        <p className="text-sm text-foreground">{state.title}</p>
        <p className="text-sm text-foreground-light">{state.text}</p>
      </CardContent>
      {view.keys.map((key) => (
        <CardContent key={key.id} className="flex items-center justify-between gap-x-4">
          <div className="min-w-0 space-y-1">
            <p className="truncate font-mono text-xs text-foreground">{key.id}</p>
            <p className="text-sm text-foreground-light">
              {key.createdAt ? (
                <>
                  Made <TimestampInfo utcTimestamp={key.createdAt} className="text-sm" />
                </>
              ) : (
                'Made with the project'
              )}
            </p>
          </div>
          <Badge variant={key.use === 'signs' ? 'success' : 'default'}>{USE_LABELS[key.use]}</Badge>
        </CardContent>
      ))}
      <CardFooter className="flex-col items-stretch justify-between gap-4 sm:flex-row sm:items-center">
        <p className="text-sm text-foreground-light" aria-live="polite">
          {view.busy ? BUSY_TEXTS[view.busy] : next.text}
        </p>
        <div className="flex shrink-0 justify-end gap-x-2">
          {undo && (
            <Button type="default" disabled={!canEdit || !!view.busy} onClick={() => onAsk('undo')}>
              {undo.label}
            </Button>
          )}
          <Button
            type="primary"
            loading={!!view.busy}
            disabled={!canEdit}
            onClick={() => onAsk(next.action)}
          >
            {next.label}
          </Button>
        </div>
      </CardFooter>
    </Card>
  )
}

const OldKeyUse = ({ view }: { view: SigningView }) => (
  <PageSection>
    <PageSectionMeta>
      <PageSectionSummary>
        <PageSectionTitle>Who still uses the old keys</PageSectionTitle>
        <PageSectionDescription>
          Seen {!IS_PHP_EDITION && 'at the gateway '}since the new secret signs, and in the SQL of the project. An app that
          nobody has opened since then does not show up here.
        </PageSectionDescription>
      </PageSectionSummary>
    </PageSectionMeta>
    <PageSectionContent className="space-y-4">
      {quietForAWeek(view) && (
        <Admonition
          type="tip"
          title="Nothing has used the old keys for 7 days"
          description="They can end now."
        />
      )}
      <Card>
        {view.oldKeyUse &&
          describeOldUse(view.oldKeyUse).map(({ id, label, at }) => (
            <CardContent key={id} className="flex items-center justify-between gap-x-4">
              <p className="text-sm text-foreground">{label}</p>
              <p className="shrink-0 text-sm text-foreground-light">
                {at ? <TimestampInfo utcTimestamp={at} className="text-sm" /> : 'Not seen'}
              </p>
            </CardContent>
          ))}
        {view.sqlWithOldKey.length > 0 && <SqlWithOldKey names={view.sqlWithOldKey} />}
      </Card>
    </PageSectionContent>
  </PageSection>
)

const SqlWithOldKey = ({ names }: { names: string[] }) => (
  <CardContent className="space-y-2">
    <p className="text-sm text-foreground">
      This SQL holds an old key. Put the new one in, because Socket does not change your SQL:
    </p>
    <ul className="list-disc space-y-1 break-words pl-4 text-sm text-foreground-light">
      {names.map((name) => (
        <li key={name}>{name}</li>
      ))}
    </ul>
  </CardContent>
)

/** What stops when the old keys end, in a dialog. */
const WhatStops = ({ view, atOnce = false }: { view: SigningView; atOnce?: boolean }) => (
  <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
    <li>
      Apps and servers with the old anon or service_role key are refused at once. Keys that start
      with sb_ are not affected.
    </li>
    {!view.signIns.pair && (
      <li>
        People who signed in before {atOnce ? 'now' : 'the switch'} are refused until their app
        renews the session, which most apps do by themselves within the hour. Nobody has to sign in
        again for it.
      </li>
    )}
    <li>
      {view.linksSafeSince ? (
        <>
          Links to private files from before{' '}
          <TimestampInfo utcTimestamp={view.linksSafeSince} className="text-sm" /> stop working.
        </>
      ) : (
        'Links to private files that exist now stop working.'
      )}
    </li>
    {!IS_PHP_EDITION && (
      <li>
        Realtime restarts for this, so live Realtime connections drop for about 10 seconds and then
        reconnect on their own.
      </li>
    )}
    <li>You can accept the old keys again for 7 days. After that they are erased.</li>
  </ul>
)

const AskFirst = ({
  action,
  view,
  onClose,
}: {
  action: SigningAction | null
  view: SigningView
  onClose: () => void
}) => {
  const { ref: projectRef } = useParams()
  const { data: project } = useSelectedProjectQuery()
  const { mutate, isPending } = useSigningStepMutation(projectRef)
  const confirm = () => action && mutate(action, { onSettled: onClose })

  const sure = action === 'replace' || (action === 'retire' && stillInUse(view))
  const title =
    action === 'replace'
      ? 'Replace the secret at once'
      : action === 'undo'
        ? UNDO_TEXTS[view.step]?.label
        : NEXT_STEP[view.step].label
  const text = action === 'undo' ? UNDO_TEXTS[view.step]?.text : NEXT_STEP[view.step].text

  const content =
    action === 'replace' || action === 'retire' ? (
      <WhatStops view={view} atOnce={action === 'replace'} />
    ) : (
      <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
        <li>{text}</li>
        <li>{RESTART_TEXT}</li>
      </ul>
    )

  return (
    <>
      <ConfirmationModal
        visible={action !== null && !sure}
        size="medium"
        variant={action === 'retire' ? 'destructive' : 'default'}
        title={title}
        confirmLabel={title}
        loading={isPending}
        onCancel={onClose}
        onConfirm={confirm}
      >
        {content}
      </ConfirmationModal>
      <TextConfirmModal
        visible={action !== null && sure}
        size="medium"
        variant="destructive"
        title={title ?? ''}
        confirmLabel={action === 'replace' ? 'Replace the secret' : 'End the old keys'}
        confirmPlaceholder="Type the name of the project"
        confirmString={project?.name || projectRef || ''}
        loading={isPending}
        onCancel={onClose}
        onConfirm={confirm}
        alert={
          action === 'retire'
            ? {
                title: 'Something still uses the old keys',
                description: 'It stops working when you go on.',
              }
            : undefined
        }
      >
        {content}
      </TextConfirmModal>
    </>
  )
}

export const SigningKeys = () => {
  const { ref: projectRef } = useParams()
  const [asking, setAsking] = useState<SigningAction | null>(null)
  const { can: canRead, isLoading: isLoadingPermissions } = useAsyncCheckPermissions(
    PermissionAction.SECRETS_READ,
    '*'
  )
  const { can: canEdit } = useAsyncCheckPermissions(PermissionAction.SECRETS_WRITE, '*')
  const { data: view, error, isPending } = useSigningKeysQuery(projectRef, { enabled: canRead })

  if (!isLoadingPermissions && !canRead) {
    return (
      <PageContainer size="small">
        <PageSection>
          <NoPermission resourceText="view the signing keys of this project" />
        </PageSection>
      </PageContainer>
    )
  }

  return (
    <PageContainer size="small">
      <PageSection>
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Signing secret</PageSectionTitle>
            <PageSectionDescription>
              Replaced in three steps, so that nobody is locked out: the new keys first work next to
              the old ones, then they sign, and at last the old ones end.
            </PageSectionDescription>
          </PageSectionSummary>
        </PageSectionMeta>
        <PageSectionContent className="space-y-4">
          {error && !view ? (
            <AlertError error={error} subject="Failed to read the signing keys" />
          ) : isPending ? (
            <GenericSkeletonLoader />
          ) : (
            <>
              {view.reason && !view.busy && (
                <Admonition
                  type="default"
                  title="Not possible right now"
                  description={view.reason}
                />
              )}
              {view.error && !view.busy && (
                <Admonition
                  type="warning"
                  title="The last step was taken back"
                  description={`${view.error} Everything works with the keys from before.`}
                />
              )}
              <CurrentState
                view={view}
                canEdit={canEdit && view.available}
                onAsk={(action) => setAsking(action)}
              />
              {view.step === 'settled' && view.undoUntil && (
                <p className="text-sm text-foreground-light">
                  The key that ended can be accepted again until{' '}
                  <TimestampInfo utcTimestamp={view.undoUntil} className="text-sm" />.
                </p>
              )}
            </>
          )}
        </PageSectionContent>
      </PageSection>

      {view && view.step !== 'first' && <NewestKeys step={view.step} changedAt={view.changedAt} />}
      {view?.step === 'switched' && <OldKeyUse view={view} />}
      {view?.step === 'settled' && view.sqlWithOldKey.length > 0 && (
        <PageSection>
          <PageSectionMeta>
            <PageSectionSummary>
              <PageSectionTitle>SQL with a key that ended</PageSectionTitle>
            </PageSectionSummary>
          </PageSectionMeta>
          <PageSectionContent>
            <Card>
              <SqlWithOldKey names={view.sqlWithOldKey} />
            </Card>
          </PageSectionContent>
        </PageSection>
      )}

      {view && <SignInTokens view={view} canEdit={canEdit && view.available} />}

      {view && (
        <PageSection>
          <PageSectionMeta>
            <PageSectionSummary>
              <PageSectionTitle>When the secret got out</PageSectionTitle>
              <PageSectionDescription>
                Takes all three steps at once. Apps with the old keys stop until they have the new
                ones.
              </PageSectionDescription>
            </PageSectionSummary>
          </PageSectionMeta>
          <PageSectionContent>
            <Card>
              <CardContent className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
                <p className="text-sm text-foreground-light">
                  Whoever has the secret or the service_role key can read and change everything in
                  this project until the old keys end.
                </p>
                <Button
                  type="danger"
                  className="shrink-0"
                  disabled={!canEdit || !view.available || !!view.busy}
                  onClick={() => setAsking('replace')}
                >
                  Replace at once
                </Button>
              </CardContent>
            </Card>
          </PageSectionContent>
        </PageSection>
      )}
      {view && <AskFirst action={asking} view={view} onClose={() => setAsking(null)} />}
    </PageContainer>
  )
}

import { useParams } from 'common'
import { useState } from 'react'
import { Badge, Button, Card, CardContent, CardFooter } from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { Input } from 'ui-patterns/DataInputs/Input'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { BUSY_TEXTS, PAIR_STEPS, type PairAction } from './SigningKeys.utils'
import { useProjectApiUrl } from '@/data/config/project-endpoint-query'
import { type SigningView, useSigningStepMutation } from '@/data/config/signing-keys-query'
import { IS_PHP_EDITION } from '@/lib/edition'

/** What the tokens of people are signed with: the project's secret, or a key pair. */
export const SignInTokens = ({ view, canEdit }: { view: SigningView; canEdit: boolean }) => {
  const { ref: projectRef } = useParams()
  const [asking, setAsking] = useState<PairAction | null>(null)
  const { data: apiUrl } = useProjectApiUrl({ projectRef })
  const { mutate, isPending } = useSigningStepMutation(projectRef)

  const { pair, past } = view.signIns
  const busy = view.busy && view.busy in PAIR_STEPS ? view.busy : null
  const step = asking && PAIR_STEPS[asking]
  const button = (action: PairAction, label: string, type: 'primary' | 'default' = 'default') => (
    <Button
      type={type}
      loading={busy === action}
      disabled={!canEdit || !!view.busy}
      onClick={() => setAsking(action)}
    >
      {label}
    </Button>
  )

  return (
    <PageSection>
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Sign-in tokens</PageSectionTitle>
          <PageSectionDescription>
            With a key pair, other servers can check who is signed in by a public address, without
            knowing a secret.
            {!IS_PHP_EDITION &&
              ' Apps that use this project as their login need it for OpenID Connect.'}
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>
      <PageSectionContent>
        <Card>
          <CardContent className="flex items-center justify-between gap-x-4">
            <div className="min-w-0 space-y-1">
              <p className="text-sm text-foreground">
                {pair ? 'Signed with a key pair (ES256)' : 'Signed with the secret (HS256)'}
              </p>
              <p className="text-sm text-foreground-light">
                {pair ? (
                  <>
                    <span className="break-all font-mono text-xs">{pair.id}</span>, made{' '}
                    <TimestampInfo utcTimestamp={pair.createdAt} className="text-sm" />
                  </>
                ) : (
                  'Only servers that know the secret can check them.'
                )}
              </p>
            </div>
            <Badge variant={pair ? 'success' : 'default'}>{pair ? 'Key pair' : 'Secret'}</Badge>
          </CardContent>
          {past.map(({ id, until }) => (
            <CardContent key={id} className="flex items-center justify-between gap-x-4">
              <div className="min-w-0 space-y-1">
                <p className="truncate font-mono text-xs text-foreground">{id}</p>
                <p className="text-sm text-foreground-light">
                  Its tokens are accepted until{' '}
                  <TimestampInfo utcTimestamp={until} className="text-sm" />
                </p>
              </div>
              <Badge>Accepted</Badge>
            </CardContent>
          ))}
          {pair && apiUrl && (
            <CardContent>
              <FormItemLayout
                isReactForm={false}
                layout="vertical"
                label="Public keys"
                description="Give this address to a server or a library that checks tokens."
              >
                <Input readOnly copy value={`${apiUrl}/auth/v1/.well-known/jwks.json`} />
              </FormItemLayout>
            </CardContent>
          )}
          <CardFooter className="flex-col items-stretch justify-between gap-4 sm:flex-row sm:items-center">
            <p className="text-sm text-foreground-light" aria-live="polite">
              {busy
                ? BUSY_TEXTS[busy]
                : 'Nobody is signed out by a change. The API keys stay as they are.'}
            </p>
            <div className="flex shrink-0 flex-wrap justify-end gap-2">
              {past.length > 0 && button('pair_end', 'End earlier pairs')}
              {pair && button('pair_stop', 'Sign with the secret')}
              {button(
                'pair',
                pair ? 'Make a new pair' : 'Use a key pair',
                pair ? 'default' : 'primary'
              )}
            </div>
          </CardFooter>
        </Card>
      </PageSectionContent>
      <ConfirmationModal
        visible={asking !== null}
        size="medium"
        variant={asking === 'pair_end' ? 'destructive' : 'default'}
        title={step?.title ?? ''}
        confirmLabel={step?.label ?? ''}
        loading={isPending}
        onCancel={() => setAsking(null)}
        onConfirm={() => asking && mutate(asking, { onSettled: () => setAsking(null) })}
      >
        <ul className="list-disc space-y-2 pl-4 text-sm text-foreground-light">
          {step?.points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      </ConfirmationModal>
    </PageSection>
  )
}

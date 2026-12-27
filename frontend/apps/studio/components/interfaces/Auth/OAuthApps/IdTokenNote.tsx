import { useParams } from 'common'
import { CardContent } from 'ui'
import { Admonition } from 'ui-patterns/admonition'

import { InlineLink } from '@/components/ui/InlineLink'
import { useSigningKeysQuery } from '@/data/config/signing-keys-query'

/** Shown until the project signs with a key pair, without which Auth makes no ID tokens. */
export const IdTokenNote = () => {
  const { ref: projectRef } = useParams()
  const { data } = useSigningKeysQuery(projectRef)
  if (!data || data.signIns.pair) return null

  return (
    <CardContent>
      <Admonition type="note" title="Apps that ask for the openid scope can't sign in yet">
        <p>
          They want an ID token, which needs a key pair. Switch one on under{' '}
          <InlineLink href={`/project/${projectRef}/settings/jwt`}>JWT Keys</InlineLink>. Other apps
          get an access token and work without it.
        </p>
      </Admonition>
    </CardContent>
  )
}

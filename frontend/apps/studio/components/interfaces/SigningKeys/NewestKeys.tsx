import { useParams } from 'common'
import { useEffect, useState } from 'react'
import { Button, Card, CardContent } from 'ui'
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
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import AlertError from '@/components/ui/AlertError'
import { type SigningView, useNewestKeysQuery } from '@/data/config/signing-keys-query'

const FIELDS = [
  { name: 'anonKey', label: 'anon', description: 'For apps and browsers' },
  {
    name: 'serviceKey',
    label: 'service_role',
    description: 'For servers only. It opens everything.',
  },
  {
    name: 'secret',
    label: 'JWT secret',
    description: 'For servers that check or sign tokens themselves',
  },
] as const

/** The keys to put into apps. They are read only when someone asks to see them. */
export const NewestKeys = ({ step, changedAt }: Pick<SigningView, 'step' | 'changedAt'>) => {
  const { ref: projectRef } = useParams()
  const [shown, setShown] = useState(false)
  const { data, error, isFetching } = useNewestKeysQuery(projectRef, { enabled: shown })

  // Another step can mean other keys
  useEffect(() => setShown(false), [changedAt])

  return (
    <PageSection>
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>{step === 'settled' ? 'Keys in use' : 'New keys'}</PageSectionTitle>
          <PageSectionDescription>
            {step === 'prepared'
              ? 'They work already. Put them into your apps and servers before the next step.'
              : 'For the apps and servers that do not use a publishable or secret key'}
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>
      <PageSectionContent>
        <Card>
          {!shown ? (
            <CardContent className="flex items-center justify-between gap-x-4">
              <p className="text-sm text-foreground-light">Hidden until you ask for them</p>
              <Button type="default" className="shrink-0" onClick={() => setShown(true)}>
                Show keys
              </Button>
            </CardContent>
          ) : error ? (
            <CardContent>
              <AlertError error={error} subject="Failed to read the keys" />
            </CardContent>
          ) : isFetching || !data ? (
            <CardContent>
              <GenericSkeletonLoader />
            </CardContent>
          ) : (
            FIELDS.map(({ name, label, description }) => (
              <CardContent key={name}>
                <FormItemLayout
                  isReactForm={false}
                  layout="flex-row-reverse"
                  className="[&>div]:md:w-1/2 [&>div>div]:w-full"
                  label={label}
                  description={description}
                >
                  <Input readOnly copy reveal={name !== 'anonKey'} value={data[name]} />
                </FormItemLayout>
              </CardContent>
            ))
          )}
        </Card>
      </PageSectionContent>
    </PageSection>
  )
}

import { useQuery } from '@tanstack/react-query'
import { Card, CardContent } from 'ui'
import { Input } from 'ui-patterns/DataInputs/Input'
import {
  PageSection,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'

import { BASE_PATH } from '@/lib/constants'

type CronEntry = { command: string; address: string; ranAt: string | null }

/** Shared hosting: the line for the host's cron jobs, and when it last ran. Only owners may read it. */
export const CronEntryPanel = () => {
  const { data } = useQuery({
    queryKey: ['self-hosted', 'cron'],
    queryFn: async (): Promise<CronEntry | null> => {
      const response = await fetch(`${BASE_PATH}/api/self-hosted/cron`)
      return response.ok ? response.json() : null
    },
    retry: false,
  })
  if (!data) return null

  return (
    <PageSection>
      <PageSectionMeta>
        <PageSectionSummary>
          <PageSectionTitle>Scheduled work</PageSectionTitle>
          <PageSectionDescription>
            Add this line to the cron jobs of your hosting account and let it run every minute.
            Scheduled jobs, daily backups and webhooks then run on time.
          </PageSectionDescription>
        </PageSectionSummary>
      </PageSectionMeta>
      <PageSectionContent>
        <Card>
          <CardContent className="flex flex-col gap-2">
            <p className="text-sm text-foreground">Command</p>
            <Input readOnly copy value={data.command} className="font-mono text-xs" />
          </CardContent>
          <CardContent className="flex flex-col gap-2">
            <p className="text-sm text-foreground">Or an address, if your host can only call one</p>
            <Input readOnly copy reveal value={data.address} className="font-mono text-xs" />
          </CardContent>
          <CardContent>
            <p className="text-sm text-foreground-light">
              {data.ranAt
                ? `Last ran ${new Date(data.ranAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
                : 'It has not run yet.'}
            </p>
          </CardContent>
        </Card>
      </PageSectionContent>
    </PageSection>
  )
}

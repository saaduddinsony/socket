import { useParams } from 'common'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Button, Card, CardContent } from 'ui'
import { Admonition } from 'ui-patterns'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import { IntegrationOverviewTab } from '../../Integration/IntegrationOverviewTab'
import { projectExample, providerExample, settingsExample } from './terraform-examples'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { IS_PHP_EDITION } from '@/lib/edition'

const Step = ({
  title,
  description,
  code,
}: {
  title: string
  description: React.ReactNode
  code: string
}) => (
  <Card>
    <CardContent className="flex flex-col gap-4 p-6">
      <div>
        <h4 className="text-base text-foreground m-0">{title}</h4>
        <p className="text-sm text-foreground-light mt-1 m-0">{description}</p>
      </div>
      <CodeBlock language="bash" value={code} hideLineNumbers className="text-xs" />
    </CardContent>
  </Card>
)

export const TerraformOverviewTab = () => {
  const { ref } = useParams()
  const { data: organization } = useSelectedOrganizationQuery()
  // The address in the browser is the one that works from outside
  const [origin, setOrigin] = useState('https://socket.example.com')
  useEffect(() => setOrigin(window.location.origin), [])

  return (
    <IntegrationOverviewTab
      actions={
        <div className="flex flex-col gap-6">
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-4 p-6">
              <div className="max-w-xl">
                <h4 className="text-base text-foreground m-0">1. Make an access token</h4>
                <p className="text-sm text-foreground-light mt-1 m-0">
                  Choose the access &quot;Manage projects&quot;. Put it in the environment variable
                  SUPABASE_ACCESS_TOKEN where Terraform runs, never in a file.
                </p>
              </div>
              <Button asChild type="default">
                <Link href="/account/tokens">Open access tokens</Link>
              </Button>
            </CardContent>
          </Card>
          <Step
            title="2. Point the provider at this server"
            description="Without the endpoint, Terraform would work on Supabase's own service."
            code={providerExample(origin)}
          />
          <Step
            title="3. Create a project"
            description="The region is only a label here: every project runs on this server."
            code={projectExample(organization?.slug ?? 'default-org-slug')}
          />
          <Step
            title="Or manage the settings of this project"
            description="Only the settings you write are changed. The others stay as they are."
            code={settingsExample(ref ?? 'default')}
          />
          <Admonition
            type="default"
            title="What Terraform cannot do here"
            description={`Edge Functions, preview branches, third-party sign-in, instance sizes, network restrictions and a new database password are refused with a message. ${
              IS_PHP_EDITION
                ? 'A project that Terraform destroys loses its tables at once. Make a backup first if you want to keep them.'
                : 'A project Terraform destroys keeps its data on this server for 7 days.'
            }`}
          />
        </div>
      }
    />
  )
}

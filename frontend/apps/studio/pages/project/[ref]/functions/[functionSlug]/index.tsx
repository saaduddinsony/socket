import { useParams } from 'common'
import { ArrowLeft } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useState } from 'react'
import {
  Badge,
  Button,
  Tabs_Shadcn_,
  TabsContent_Shadcn_,
  TabsList_Shadcn_,
  TabsTrigger_Shadcn_,
} from 'ui'
import { Admonition } from 'ui-patterns/admonition'
import { PageContainer } from 'ui-patterns/PageContainer'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { FunctionEditor } from '@/components/interfaces/ServerFunctions/FunctionEditor'
import { FunctionLogs } from '@/components/interfaces/ServerFunctions/FunctionLogs'
import { FunctionSchedules } from '@/components/interfaces/ServerFunctions/FunctionSchedules'
import { FunctionSettings } from '@/components/interfaces/ServerFunctions/FunctionSettings'
import { FunctionTest } from '@/components/interfaces/ServerFunctions/FunctionTest'
import { PhpFunctionNotice } from '@/components/interfaces/ServerFunctions/PhpFunctions'
import { ServiceNotice } from '@/components/interfaces/ServerFunctions/ServiceNotice'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import FunctionsLayout from '@/components/layouts/FunctionsLayout/FunctionsLayout'
import { useFunctionQuery } from '@/data/functions/functions-query'
import type { NextPageWithLayout } from '@/types'

const TABS = [
  { id: 'code', label: 'Code' },
  { id: 'test', label: 'Test' },
  { id: 'logs', label: 'Logs' },
  { id: 'schedules', label: 'Schedules' },
  { id: 'settings', label: 'Settings' },
]

const FunctionPage: NextPageWithLayout = () => {
  const router = useRouter()
  const { ref, functionSlug: slug } = useParams()
  const { data: fn, error, isPending } = useFunctionQuery(ref, slug)
  const [dirty, setDirty] = useState(false)

  const asked = typeof router.query.tab === 'string' ? router.query.tab : 'code'
  const tab = TABS.some((item) => item.id === asked) ? asked : 'code'
  const setTab = (next: string) =>
    router.replace(
      { pathname: router.pathname, query: { ref, functionSlug: slug, tab: next } },
      undefined,
      {
        shallow: true,
      }
    )

  return (
    <PageContainer size="large" className="flex flex-col gap-5 py-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button asChild type="default" size="tiny" icon={<ArrowLeft size={14} />}>
          <Link href={`/project/${ref}/functions`}>Functions</Link>
        </Button>
        <h1 className="heading-title min-w-0 truncate">{fn?.name ?? slug}</h1>
        {fn && !fn.verify_jwt && <Badge variant="warning">Public</Badge>}
        {fn && fn.name !== fn.slug && (
          <code className="text-xs text-foreground-lighter">{fn.slug}</code>
        )}
      </div>

      <ServiceNotice projectRef={ref} />
      {fn && <PhpFunctionNotice projectRef={ref} fn={fn} dirty={dirty} />}

      {isPending ? (
        <GenericSkeletonLoader />
      ) : error || !fn ? (
        <Admonition
          type="warning"
          title="This function could not be opened"
          description={error?.message ?? 'It may have been deleted.'}
        />
      ) : (
        <Tabs_Shadcn_ value={tab} onValueChange={setTab} className="flex flex-col gap-5">
          <TabsList_Shadcn_ className="flex-wrap gap-x-5">
            {TABS.map((item) => (
              <TabsTrigger_Shadcn_ key={item.id} value={item.id}>
                {item.label}
                {item.id === 'code' && dirty && (
                  <span
                    className="ml-1.5 size-1.5 rounded-full bg-warning"
                    aria-label="Changes not deployed"
                  />
                )}
              </TabsTrigger_Shadcn_>
            ))}
          </TabsList_Shadcn_>
          {/* The editor stays mounted, so that changes survive a look at the logs */}
          <TabsContent_Shadcn_
            value="code"
            forceMount
            className="mt-0 data-[state=inactive]:hidden"
          >
            <FunctionEditor key={fn.id} projectRef={ref} fn={fn} onDirtyChange={setDirty} />
          </TabsContent_Shadcn_>
          <TabsContent_Shadcn_ value="test" className="mt-0">
            <FunctionTest projectRef={ref} fn={fn} />
          </TabsContent_Shadcn_>
          <TabsContent_Shadcn_ value="logs" className="mt-0">
            <FunctionLogs projectRef={ref} slug={fn.slug} />
          </TabsContent_Shadcn_>
          <TabsContent_Shadcn_ value="schedules" className="mt-0">
            <FunctionSchedules projectRef={ref} fn={fn} />
          </TabsContent_Shadcn_>
          <TabsContent_Shadcn_ value="settings" className="mt-0">
            <FunctionSettings key={`${fn.name}:${fn.verify_jwt}`} projectRef={ref} fn={fn} />
          </TabsContent_Shadcn_>
        </Tabs_Shadcn_>
      )}
    </PageContainer>
  )
}

FunctionPage.getLayout = (page) => (
  <DefaultLayout>
    <FunctionsLayout title="Functions">{page}</FunctionsLayout>
  </DefaultLayout>
)

export default FunctionPage

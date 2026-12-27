import { Code2 } from 'lucide-react'

import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import type { NextPageWithLayout } from '@/types'

/**
 * Socket does not run Edge Functions yet. The page says so, in place of the
 * invented request numbers it used to show.
 */
const EdgeFunctionsObservabilityPage: NextPageWithLayout = () => (
  <div className="flex flex-col gap-6 px-5 py-6 mx-auto w-full max-w-7xl">
    <div>
      <h1 className="heading-title">Edge Functions</h1>
      <p className="text-sm text-foreground-light mt-1">
        Invocations, errors and run times of your functions.
      </p>
    </div>
    <div className="flex flex-col items-center gap-3 rounded-3xl border border-default bg-surface-100 px-6 py-16 text-center">
      <Code2 size={20} className="text-foreground-lighter" />
      <p className="text-sm text-foreground">Socket does not run Edge Functions yet</p>
      <p className="text-sm text-foreground-light max-w-md">
        Nothing is measured here until it does. Requests to your database, Auth, Storage and
        Realtime are on the other pages of this section.
      </p>
    </div>
  </div>
)

EdgeFunctionsObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Edge Functions">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default EdgeFunctionsObservabilityPage

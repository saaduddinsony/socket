import { useParams } from 'common'
import Link from 'next/link'
import { useMemo } from 'react'
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from 'ui'

import { formatDuration } from '@/components/interfaces/ServerFunctions/ServerFunctions.utils'
import DefaultLayout from '@/components/layouts/DefaultLayout'
import ObservabilityLayout from '@/components/layouts/ObservabilityLayout/ObservabilityLayout'
import { useFunctionStatsQuery } from '@/data/functions/functions-query'
import type { NextPageWithLayout } from '@/types'

type Hour = { key: string; label: string; requests: number; errors: number }

/** The last 24 hours, oldest first, with a zero for every hour nothing was called */
function lastDay(rows: { hour: string; requests: number; errors: number }[]): Hour[] {
  const counted = new Map<number, { requests: number; errors: number }>()
  for (const row of rows) {
    const at = Math.floor(new Date(row.hour).getTime() / 3_600_000)
    const sum = counted.get(at) ?? { requests: 0, errors: 0 }
    counted.set(at, { requests: sum.requests + row.requests, errors: sum.errors + row.errors })
  }
  const now = Math.floor(Date.now() / 3_600_000)
  return Array.from({ length: 24 }, (_, index) => {
    const at = now - 23 + index
    const sum = counted.get(at) ?? { requests: 0, errors: 0 }
    const label = new Date(at * 3_600_000).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })
    return { key: String(at), label, ...sum }
  })
}

/**
 * Requests, errors and run times of the project's server functions over the
 * last 24 hours, counted from the request log the functions service keeps.
 */
const EdgeFunctionsObservabilityPage: NextPageWithLayout = () => {
  const { ref } = useParams()
  const { data, isPending, isError } = useFunctionStatsQuery(ref)

  const hours = useMemo(() => lastDay(data?.hours ?? []), [data?.hours])
  const functions = useMemo(
    () => [...(data?.functions ?? [])].sort((a, b) => b.requests - a.requests),
    [data?.functions]
  )
  const requests = functions.reduce((sum, fn) => sum + fn.requests, 0)
  const errors = functions.reduce((sum, fn) => sum + fn.errors, 0)
  const time = functions.reduce((sum, fn) => sum + (fn.average_ms ?? 0) * fn.requests, 0)
  const tallest = Math.max(1, ...hours.map((hour) => hour.requests))

  const numbers = [
    { label: 'Requests', value: requests.toLocaleString() },
    { label: 'Errors', value: errors.toLocaleString() },
    { label: 'Average run time', value: requests ? formatDuration(Math.round(time / requests)) : 'No data' },
  ]

  return (
    <div className="flex flex-col gap-6 px-5 py-6 mx-auto w-full max-w-7xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="heading-title">Edge Functions</h1>
          <p className="text-sm text-foreground-light mt-1">
            Requests, errors and run times of your functions in the last 24 hours.
          </p>
        </div>
        <Button asChild type="default">
          <Link href={`/project/${ref}/functions`}>Open Functions</Link>
        </Button>
      </div>

      {isError ? (
        <div className="rounded-3xl border border-default bg-surface-100 px-6 py-10 text-center text-sm text-foreground-light">
          The numbers could not be read. Try again in a moment.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {numbers.map((number) => (
              <div
                key={number.label}
                className="rounded-3xl border border-default bg-surface-100 px-6 py-5"
              >
                <p className="text-sm text-foreground-light">{number.label}</p>
                <p className="mt-1 text-2xl text-foreground tabular-nums">
                  {isPending ? '…' : number.value}
                </p>
              </div>
            ))}
          </div>

          <div className="rounded-3xl border border-default bg-surface-100 px-6 py-5">
            <p className="text-sm text-foreground">Requests per hour</p>
            <p className="text-xs text-foreground-lighter">
              Dark bars are all requests. The red part is requests that ended in an error.
            </p>
            <div
              className="mt-4 flex h-32 items-end gap-1"
              role="img"
              aria-label="Requests per hour"
            >
              {hours.map((hour) => (
                <div
                  key={hour.key}
                  className="flex h-full flex-1 flex-col justify-end"
                  title={`${hour.label}: ${hour.requests} requests, ${hour.errors} errors`}
                >
                  <div
                    className="w-full rounded-t bg-destructive"
                    style={{ height: `${(hour.errors / tallest) * 100}%` }}
                  />
                  <div
                    className="w-full bg-foreground"
                    style={{
                      height: `${((hour.requests - hour.errors) / tallest) * 100}%`,
                      minHeight: 1,
                      borderRadius: hour.errors ? 0 : '4px 4px 0 0',
                    }}
                  />
                </div>
              ))}
            </div>
            <div className="mt-2 flex justify-between text-xs text-foreground-lighter">
              <span>{hours[0]?.label}</span>
              <span>{hours[hours.length - 1]?.label}</span>
            </div>
          </div>

          <div className="overflow-hidden rounded-3xl border border-default bg-surface-100">
            {functions.length === 0 ? (
              <p className="px-6 py-10 text-center text-sm text-foreground-light">
                {isPending ? 'Loading…' : 'No function was called in the last 24 hours.'}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Function</TableHead>
                    <TableHead className="text-right">Requests</TableHead>
                    <TableHead className="text-right">Errors</TableHead>
                    <TableHead className="text-right">Average run time</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {functions.map((fn) => (
                    <TableRow key={fn.slug}>
                      <TableCell>
                        <Link
                          href={`/project/${ref}/functions/${fn.slug}?tab=logs`}
                          className="text-foreground hover:underline"
                        >
                          {fn.slug}
                        </Link>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {fn.requests.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {fn.errors.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatDuration(fn.average_ms)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </>
      )}
    </div>
  )
}

EdgeFunctionsObservabilityPage.getLayout = (page) => (
  <DefaultLayout>
    <ObservabilityLayout title="Edge Functions">{page}</ObservabilityLayout>
  </DefaultLayout>
)

export default EdgeFunctionsObservabilityPage

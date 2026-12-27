import { useDebounce } from '@uidotdev/usehooks'
import { useParams } from 'common'
import { ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react'
import { Fragment, useState } from 'react'
import {
  Button,
  Card,
  cn,
  Input,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from 'ui'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'

import { actionName, AUDIT_ACTIONS } from './AuditLog.utils'
import AlertError from '@/components/ui/AlertError'
import { useAuditLogQuery } from '@/data/auth/audit-log-query'

const NO_REFRESHES = 'no-refreshes'
const EVERYTHING = 'everything'

export const AuditLog = () => {
  const { ref: projectRef } = useParams()
  const [shown, setShown] = useState(NO_REFRESHES)
  const [text, setText] = useState('')
  const search = useDebounce(text.trim(), 400)
  const [openId, setOpenId] = useState<string>()

  const {
    data,
    error,
    isError,
    isPending,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useAuditLogQuery(projectRef, {
    action: shown === NO_REFRESHES || shown === EVERYTHING ? '' : shown,
    hideRefreshes: shown === NO_REFRESHES,
    search,
  })
  const entries = data?.pages.flatMap((page) => page.entries) ?? []
  // The Auth service notes an address for a few actions only
  const withAddresses = entries.some((entry) => entry.ip)
  const filtered = search !== '' || shown !== EVERYTHING

  return (
    <PageSection>
      <PageSectionContent className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            size="tiny"
            icon={<Search size={12} />}
            className="w-full sm:w-72"
            placeholder="Email, phone or user ID"
            aria-label="Search the log"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <Select_Shadcn_ value={shown} onValueChange={setShown}>
            <SelectTrigger_Shadcn_ size="tiny" className="w-full sm:w-72" aria-label="Actions">
              <SelectValue_Shadcn_ />
            </SelectTrigger_Shadcn_>
            <SelectContent_Shadcn_>
              <SelectItem_Shadcn_ value={NO_REFRESHES}>All but renewed sessions</SelectItem_Shadcn_>
              <SelectItem_Shadcn_ value={EVERYTHING}>Everything</SelectItem_Shadcn_>
              {Object.entries(AUDIT_ACTIONS).map(([action, name]) => (
                <SelectItem_Shadcn_ key={action} value={action}>
                  {name}
                </SelectItem_Shadcn_>
              ))}
            </SelectContent_Shadcn_>
          </Select_Shadcn_>
          <Button
            type="default"
            className="sm:ml-auto"
            icon={<RefreshCw className={cn(isFetching && 'animate-spin')} />}
            onClick={() => refetch()}
          >
            Refresh
          </Button>
        </div>

        {isError && <AlertError error={error} subject="Failed to read the log" />}
        {isPending && <GenericSkeletonLoader />}
        {data && (
          <Card>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <span className="sr-only">Details</span>
                  </TableHead>
                  <TableHead>Time</TableHead>
                  <TableHead>What happened</TableHead>
                  <TableHead>Who</TableHead>
                  {withAddresses && <TableHead>IP address</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5}>
                      <p className="text-sm text-foreground">
                        {filtered ? 'No entries match' : 'No entries yet'}
                      </p>
                      <p className="text-sm text-foreground-lighter">
                        {filtered
                          ? 'Choose Everything or search for something else.'
                          : 'Sign-ins and changes to accounts show here as they happen.'}
                      </p>
                    </TableCell>
                  </TableRow>
                )}
                {entries.map((entry) => {
                  const isOpen = openId === entry.id
                  return (
                    <Fragment key={entry.id}>
                      <TableRow>
                        <TableCell>
                          <Button
                            type="text"
                            className="px-1"
                            aria-expanded={isOpen}
                            aria-label="Show everything about this entry"
                            icon={isOpen ? <ChevronDown /> : <ChevronRight />}
                            onClick={() => setOpenId(isOpen ? undefined : entry.id)}
                          />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <TimestampInfo utcTimestamp={entry.at} className="text-xs" />
                        </TableCell>
                        <TableCell>
                          <p>{actionName(entry.action)}</p>
                          {entry.provider && (
                            <p className="text-xs text-foreground-lighter">
                              With {entry.provider}
                            </p>
                          )}
                        </TableCell>
                        <TableCell>
                          <p className="break-all">{entry.actor ?? entry.actorId ?? 'Unknown'}</p>
                          {entry.about && (
                            <p className="text-xs text-foreground-lighter break-all">
                              About {entry.about}
                            </p>
                          )}
                        </TableCell>
                        {withAddresses && (
                          <TableCell className="font-mono text-xs">{entry.ip ?? '-'}</TableCell>
                        )}
                      </TableRow>
                      {isOpen && (
                        <TableRow>
                          <TableCell colSpan={5}>
                            <pre className="m-0 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded border border-default bg-surface-200 p-3 text-xs">
                              {JSON.stringify(entry.payload, null, 2)}
                            </pre>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
          </Card>
        )}
        {hasNextPage && (
          <Button type="default" loading={isFetchingNextPage} onClick={() => fetchNextPage()}>
            Show older entries
          </Button>
        )}
      </PageSectionContent>
    </PageSection>
  )
}

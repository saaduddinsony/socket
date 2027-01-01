import dayjs from 'dayjs'
import { TimestampInfo } from 'ui-patterns/TimestampInfo'
import { TableCell } from 'ui/src/components/shadcn/ui/table'

interface TokenNameCellProps {
  name: string
  tokenAlias: string
}

export const TokenNameCell = ({ name, tokenAlias }: TokenNameCellProps) => (
  <TableCell className="w-auto max-w-96">
    <p className="truncate" title={name}>
      {name}
    </p>
    <p
      className="font-mono text-foreground-lighter truncate text-xs mt-1 max-w-32 sm:max-w-48 lg:max-w-full"
      title={tokenAlias}
    >
      {tokenAlias}
    </p>
  </TableCell>
)

interface LastUsedCellProps {
  lastUsedAt: string | null | undefined
}

export const LastUsedCell = ({ lastUsedAt }: LastUsedCellProps) => (
  <TableCell className="text-foreground-light min-w-28">
    {lastUsedAt ? (
      <TimestampInfo
        utcTimestamp={lastUsedAt}
        label={dayjs(lastUsedAt).fromNow()}
        className="text-sm"
      />
    ) : (
      <p className="text-foreground-light text-sm">Never used</p>
    )}
  </TableCell>
)

/** Who made a token, worked out server-side from its signed maker line. */
export type TokenMaker =
  | { state: 'known'; id: string; email: string | null; sharedLogin: boolean }
  | { state: 'unknown' }
  | { state: 'changed' }

interface MakerCellProps {
  maker?: TokenMaker
}

/** Who made a token, honest about what we can and can't tell. */
export const MakerCell = ({ maker }: MakerCellProps) => {
  let text = 'Not recorded'
  let muted = true
  if (maker?.state === 'known') {
    text = maker.sharedLogin ? 'Shared login' : (maker.email ?? 'A team member')
    muted = false
  } else if (maker?.state === 'changed') {
    text = 'Record changed'
  }
  return (
    <TableCell className="min-w-36">
      <p className={muted ? 'text-foreground-lighter text-sm' : 'text-foreground-light text-sm'} title={text}>
        {text}
      </p>
    </TableCell>
  )
}

interface ExpiresCellProps {
  expiresAt: string | null | undefined
}

export const ExpiresCell = ({ expiresAt }: ExpiresCellProps) => (
  <TableCell className="min-w-28 text-foreground-light">
    {expiresAt ? (
      dayjs(expiresAt).isBefore(dayjs()) ? (
        <TimestampInfo utcTimestamp={expiresAt} label="Expired" className="text-sm" />
      ) : (
        <TimestampInfo
          utcTimestamp={expiresAt}
          label={dayjs(expiresAt).format('DD MMM YYYY')}
          className="text-sm"
        />
      )
    ) : (
      <p className="text-foreground-light text-sm">Never</p>
    )}
  </TableCell>
)

const ACCESS_LABELS: Record<string, string> = {
  read: 'Read only',
  write: 'Read and write',
  full: 'Read, write and secret keys',
  manage: 'Manage projects',
}

interface AccessCellProps {
  access?: string | null
  projectRefs?: string[] | null
}

/** What a self-hosted token may do, and on which projects */
export const AccessCell = ({ access, projectRefs }: AccessCellProps) => (
  <TableCell className="min-w-36 text-foreground-light">
    <p className="text-sm">{ACCESS_LABELS[access ?? 'full'] ?? access}</p>
    <p
      className="text-xs text-foreground-lighter mt-1 truncate max-w-48"
      title={projectRefs?.join(', ')}
    >
      {projectRefs && projectRefs.length > 0
        ? projectRefs.length === 1
          ? `Project ${projectRefs[0]}`
          : `${projectRefs.length} projects`
        : 'All projects'}
    </p>
  </TableCell>
)

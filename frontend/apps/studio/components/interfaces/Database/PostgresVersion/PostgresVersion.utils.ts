import { formatSize } from '../Backups/SelfHosted/Backups.utils'
import type {
  PostgresCheck,
  PostgresMove,
  PostgresVersionStatus,
} from '@/lib/api/self-hosted/postgres-version'

/** Which of its faces the page shows. */
export type PostgresView = 'unknown' | 'shared' | 'newest' | 'can-move' | 'moved' | 'went-back'

export function viewOf(status: PostgresVersionStatus): PostgresView {
  if (status.shared) return 'shared'
  if (status.major === null) return 'unknown'
  // The copy that is not in use comes first: until it is gone the project cannot move again
  if (status.move?.state === 'undone') return 'went-back'
  if (status.major < status.newest) return 'can-move'
  return status.move?.canUndo ? 'moved' : 'newest'
}

/** "about 2 minutes", for how long a project does not answer. */
export function aboutHowLong(seconds: number) {
  if (seconds < 90) return 'about a minute'
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 90) return `about ${minutes} minutes`
  return `about ${Math.round(minutes / 60)} hours`
}

/** What a check that found nothing in the way says, in the order a person needs it. */
export function checkFacts(check: PostgresCheck): string[] {
  const facts: string[] = []
  if (check.stopSeconds !== undefined) {
    facts.push(
      `The project does not answer for ${aboutHowLong(check.stopSeconds)} while its data is copied${
        check.databaseBytes ? ` (${formatSize(check.databaseBytes)})` : ''
      }.`
    )
  }
  if (check.neededBytes !== undefined && check.freeBytes !== undefined) {
    facts.push(
      `Disk space is enough: ${formatSize(check.neededBytes)} needed, ${formatSize(check.freeBytes)} free.`
    )
  }
  if (check.imageHere === false && check.target) {
    facts.push(
      `Postgres ${check.target} is downloaded first, about 500 MB, while the project runs on.`
    )
  }
  return [...facts, ...check.notes]
}

/** What was compared after a move, in one sentence. */
export function comparedText(move: PostgresMove): string | null {
  if (!move.report) return null
  const { tables, rows } = move.report
  return `Socket compared ${tables.toLocaleString('en-US')} tables with ${rows.toLocaleString('en-US')} rows before it switched, and they were the same.`
}

/** What going back leaves behind, said before the button is pressed. */
export function lostByGoingBack(move: PostgresMove, isDefaultProject: boolean, since: string) {
  const lost = [
    `Everything written since the move on ${since} is not in the old database: rows, sign-ups, changes to tables and settings, and the records of uploaded files.`,
  ]
  if (isDefaultProject) {
    lost.push(
      move.projectsSince.length
        ? `The dashboard keeps its list of projects in this database. ${
            move.projectsSince.length === 1 ? 'This project was' : 'These projects were'
          } made since and will be missing from it, although ${
            move.projectsSince.length === 1 ? 'it keeps' : 'they keep'
          } running: ${move.projectsSince.join(', ')}.`
        : 'The dashboard keeps its own settings in this database. Those changed since go back too.'
    )
  }
  return lost
}

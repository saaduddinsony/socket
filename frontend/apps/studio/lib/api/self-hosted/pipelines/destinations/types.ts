import type { Change, SourceTable } from '../changes'

/** What a pipeline needs from a place it sends changes to. */
export interface Destination {
  /**
   * Makes sure the table exists there with these columns. Never touches a table that this
   * pipeline did not make.
   */
  prepare(table: SourceTable): Promise<void>
  /** Empties the pipeline's own copy of a table, before its rows are copied (again) */
  reset(table: SourceTable): Promise<void>
  /** Writes all of it, or throws. The same changes can arrive twice after a failure. */
  write(changes: Change[]): Promise<void>
  close(): Promise<void>
}

/** A problem that a person has to solve, in words for that person */
export class DestinationError extends Error {}

export const ownerMark = (pipelineId: string) => `socket pipeline ${pipelineId}`
